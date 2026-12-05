import { useMemo, useState } from "react";
import { Sheet, SelectField, TextField } from "../../design-system";
import { committedForProduct } from "../../lib/inventory";
import { totalStock } from "../../lib/variants";
import type { Order, PointEntry, PointOfSale, PointOperation, Product, Purchase } from "../../types";
import { productHistoryEvents, type ProductHistoryEvent } from "../../lib/productHistory";

type EventFilter = "all" | ProductHistoryEvent["kind"];

export function ProductHistorySheet({ product, purchases, orders, pointEntries = [], pointOperations = [], points = [], onClose }: {
  product: Product;
  purchases: Purchase[];
  orders: Order[];
  pointEntries?: PointEntry[];
  pointOperations?: PointOperation[];
  points?: PointOfSale[];
  onClose: () => void;
}) {
  const [kind, setKind] = useState<EventFilter>("all");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [variant, setVariant] = useState("all");
  const events = useMemo(() => productHistoryEvents(product, purchases, orders, pointEntries, pointOperations, points), [product, purchases, orders, pointEntries, pointOperations, points]);
  const visible = events.filter((event) =>
    (kind === "all" || event.kind === kind) &&
    (!from || (event.effectiveAt ?? event.recordedAt ?? "").slice(0, 10) >= from) &&
    (!to || (event.effectiveAt ?? event.recordedAt ?? "").slice(0, 10) <= to) &&
    (variant === "all" || (event.variantId ?? "") === variant)
  );
  const available = totalStock(product);
  const committed = committedForProduct(orders, product.storeId, product.id);
  const physical = available === null ? null : available + committed;
  const variants = product.variants ?? [];

  return (
    <Sheet open title="Historial de existencias" onClose={onClose}>
      <div className="space-y-4">
        <div>
          <h3 className="font-semibold text-ink">{product.name}</h3>
          <p className="text-sm text-on-surface-soft">{product.sku ? `Clave: ${product.sku}` : "Sin clave registrada"}</p>
        </div>

        <dl className="grid grid-cols-3 gap-2 rounded-lg bg-surface-muted p-3 text-center">
          <div><dt className="text-xs text-on-surface-soft">Físico</dt><dd className="font-semibold">{physical ?? "Sin dato"}</dd></div>
          <div><dt className="text-xs text-on-surface-soft">Comprometido</dt><dd className="font-semibold">{committed}</dd></div>
          <div><dt className="text-xs text-on-surface-soft">Disponible</dt><dd className="font-semibold">{available ?? "No calculable"}</dd></div>
        </dl>
        {physical === null && <p className="text-sm text-on-surface-soft">No hay una existencia física registrada para este producto.</p>}
        <p className="text-sm text-on-surface-soft">Cobertura parcial: aquí aparecen compras recibidas, entregas, incidencias y movimientos de punto con evidencia guardada. Los ajustes manuales y las reservas/liberaciones pasadas no conservan un historial completo; por eso esta lista no reconstruye saldos históricos.</p>

        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          <SelectField label="Tipo" value={kind} onChange={(value) => setKind(value as EventFilter)} options={[
            { value: "all", label: "Todos" }, { value: "purchase", label: "Compras" }, { value: "delivery", label: "Entregas" }, { value: "incident", label: "Incidencias" }, { value: "point", label: "Puntos de venta" }, { value: "cancellation", label: "Cancelaciones" },
          ]} />
          <TextField label="Desde" type="date" value={from} onChange={(event) => setFrom(event.target.value)} />
          <TextField label="Hasta" type="date" value={to} onChange={(event) => setTo(event.target.value)} />
          {variants.length > 0 && <SelectField label="Variante" value={variant} onChange={setVariant} options={[{ value: "all", label: "Todas" }, ...variants.map((item) => ({ value: item.id, label: item.color }))]} />}
        </div>

        {visible.length === 0 ? (
          <p className="py-4 text-center text-sm text-on-surface-soft">{events.length === 0 ? "No hay movimientos verificables guardados para esta ficha." : "No hay movimientos que coincidan con estos filtros."}</p>
        ) : (
          <ol className="divide-y divide-rule">
            {visible.map((event) => <li key={event.id} className="py-3">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="font-medium text-ink">{event.title}{event.variantLabel ? ` · ${event.variantLabel}` : ""}</p>
                  <p className="text-sm text-on-surface-soft">{event.direction === "estado" ? "Estado registrado" : `${event.direction === "salida" ? "Salida" : event.direction === "entrada" ? "Entrada" : event.direction === "cuarentena" ? "Cuarentena" : "Baja"}: ${event.quantity} ${event.quantity === 1 ? "pieza" : "piezas"}`}</p>
                  <p className="text-xs text-on-surface-soft">
                    {event.kind === "cancellation" ? "El registro no conserva una fecha de cancelación." : event.kind === "purchase" ? `Fecha de compra: ${event.effectiveAt ?? "sin dato"}${event.recordedAt ? ` · recibida: ${event.recordedAt.slice(0, 10)}` : ""}` : `Fecha efectiva: ${event.effectiveAt ?? "sin dato"}${event.recordedAt ? ` · registrada: ${event.recordedAt.slice(0, 10)}` : ""}`}
                  </p>
                  {event.note && <p className="mt-1 text-xs text-on-surface-soft">{event.note}</p>}
                </div>
                <a href={event.sourcePath} target="_blank" rel="noreferrer" className="min-w-0 max-w-[45%] break-words rounded-lg px-2 py-2 text-right text-sm font-medium text-terracotta underline underline-offset-2">{event.sourceLabel}</a>
              </div>
            </li>)}
          </ol>
        )}
      </div>
    </Sheet>
  );
}
