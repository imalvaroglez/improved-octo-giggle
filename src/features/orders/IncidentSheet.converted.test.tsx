// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ToastProvider } from "../../design-system";
import { IncidentSheet } from "./IncidentSheet";
import type { Order, OrderIncident } from "../../types";

// #563 r2 (dictamen UX de Testing): abrir una incidencia EXISTENTE de un
// pedido convertido oculta los controles de escritura (modo consulta) — la
// hoja debe informar que el pedido ya es historial y dónde continúa la
// gestión (Puntos de venta / corte del punto), no quedar muda.

const mocks = vi.hoisted(() => ({
  state: { products: [] },
  activeStore: { id: "s1" },
  openIncident: vi.fn(),
  applyIncidentEvent: vi.fn(),
}));
vi.mock("../../app/StoreProvider", () => ({ useStore: () => mocks }));

const NOW = "2026-11-20T10:00:00.000Z";

const incident: OrderIncident = {
  id: "inc-1",
  lineId: "l1",
  productId: "p1",
  productName: "Collar",
  quantity: 1,
  reason: "Piedra fallada",
  originalUnitPriceCents: 7600,
  events: [],
};

const convertedOrder: Order = {
  id: "o1",
  storeId: "s1",
  customerId: "c1",
  items: [{ lineId: "l1", productId: "p1", productName: "Collar", quantity: 1, unitPrice: 760, subtotal: 760 }],
  deposit: 0,
  orderStatus: "delivered",
  paymentStatus: "paid",
  convertedToPointId: "s1__mostrador",
  incidents: [incident],
  createdAt: NOW,
  updatedAt: NOW,
};

function mount(order: Order) {
  render(
    <ToastProvider>
      <IncidentSheet open order={order} onClose={() => {}} />
    </ToastProvider>
  );
}

describe("#563 r2: incidencias de un pedido convertido orientan el siguiente paso", () => {
  it("con incidencia existente: sin controles de escritura PERO con nota de historial y dónde continuar", () => {
    mount(convertedOrder);
    // La incidencia registrada sigue visible como consulta (línea afectada).
    expect(screen.getByText(/Collar/)).toBeInTheDocument();
    // Sin registro nuevo ni acciones de escritura.
    expect(screen.queryByRole("button", { name: "Registrar problema" })).toBeNull();
    expect(screen.queryByText("Registrar problema")).toBeNull();
    // La hoja EXPLICA el modo consulta y orienta: historial + Puntos de venta + corte.
    expect(screen.getByText(/ya es historial/i)).toBeInTheDocument();
    expect(screen.getByText(/Puntos de venta/i)).toBeInTheDocument();
    expect(screen.getByText(/corte/i)).toBeInTheDocument();
  });

  it("sin incidencias: la misma orientación reemplaza al texto viejo de sólo-anuncio", () => {
    mount({ ...convertedOrder, incidents: [] });
    expect(screen.getByText(/ya es historial/i)).toBeInTheDocument();
    expect(screen.getByText(/Puntos de venta/i)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Registrar problema" })).toBeNull();
    // M1 (adversarial): el texto imperativo de pedidos vivos no convive con la nota de historial.
    expect(screen.queryByText(/Registra el problema apenas lo reporte/i)).toBeNull();
  });

  it("con eventos ya registrados: la incidencia sigue consultable y la orientación no se repite por tarjeta", () => {
    const withEvents: OrderIncident = {
      ...incident,
      events: [{ id: "e-open", kind: "opened", at: NOW, by: "u1" }],
    };
    mount({ ...convertedOrder, incidents: [withEvents, { ...incident, id: "inc-2" }] });
    expect(screen.getAllByText(/ya es historial/i)).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "Registrar problema" })).toBeNull();
  });
});
