// @vitest-environment jsdom
// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { ToastProvider } from "../../design-system";
import { OrderViewScreen } from "./OrderViewScreen";
import { fixtureState } from "../../lib/testFixtures";
import { orderReference } from "../../lib/orders";
import { resetReturnOriginForTests, setReturnOrigin, takeReturnOrigin } from "../../lib/returnOrigin";
import type { AppState } from "../../types";

const mocks = vi.hoisted(() => ({ state: null as null | AppState, stateStatus: "ready", upsertOrder: vi.fn(), loadOrderPayments: vi.fn(async () => {}), registerOrderPayment: vi.fn(), navigate: vi.fn() }));
vi.mock("../../lib/router", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../lib/router")>(),
  navigate: mocks.navigate,
}));
vi.mock("../../app/StoreProvider", () => ({
  useStore: () => ({
    state: mocks.state,
    activeStore: mocks.state?.stores.find((st) => st.id === mocks.state!.activeStoreId) ?? null,
    stateStatus: mocks.stateStatus,
    upsertOrder: mocks.upsertOrder,
    payments: [],
    loadOrderPayments: mocks.loadOrderPayments,
    registerOrderPayment: mocks.registerOrderPayment,
    financial: { status: "idle" as const, cardPayments: [] },
    loadFinancialPosition: async () => {},
    registerCardPayment: async () => {},
  }),
}));

beforeEach(() => {
  cleanup();
  globalThis.localStorage?.clear();
  resetReturnOriginForTests();
  mocks.navigate.mockReset();
  mocks.upsertOrder.mockReset().mockImplementation(async (order: unknown) => order);
});

describe("OrderViewScreen — consulta sin edición (#668)", () => {
  it("muestra el pedido correcto identificado por su folio, sin guardar nada al consultar", () => {
    const state = fixtureState();
    mocks.state = state;
    const order = state.orders.find((o) => o.storeId === state.activeStoreId)!;
    render(<ToastProvider><OrderViewScreen orderId={order.id} /></ToastProvider>);
    expect(screen.getAllByText(new RegExp(orderReference(order.id))).length).toBeGreaterThanOrEqual(1); // encabezado + tarjeta
    expect(screen.getByRole("button", { name: "Editar pedido" })).toBeTruthy();
    expect(screen.getByRole("button", { name: /← Inicio/ })).toBeTruthy();
    expect(mocks.upsertOrder).not.toHaveBeenCalled();
  });

  it("«Editar pedido» abre el editor del MISMO pedido y registra la consulta como retorno", () => {
    const state = fixtureState();
    mocks.state = state;
    const order = state.orders.find((o) => o.storeId === state.activeStoreId)!;
    render(<ToastProvider><OrderViewScreen orderId={order.id} /></ToastProvider>);
    fireEvent.click(screen.getByRole("button", { name: "Editar pedido" }));
    expect(mocks.navigate).toHaveBeenCalledWith(`/pedidos/${order.id}`);
    expect(takeReturnOrigin(order.id)).toBe(`/pedidos/${order.id}/ver`);
  });

  it("conserva el regreso al cierre mensual al consultar y editar un pedido de su cola", () => {
    const state = fixtureState();
    mocks.state = state;
    const order = state.orders.find((o) => o.storeId === state.activeStoreId)!;
    setReturnOrigin(order.id, "/productos/cierre");
    render(<ToastProvider><OrderViewScreen orderId={order.id} /></ToastProvider>);
    fireEvent.click(screen.getByRole("button", { name: "← Cierre mensual" }));
    expect(mocks.navigate).toHaveBeenCalledWith("/productos/cierre");
    mocks.navigate.mockReset();
    fireEvent.click(screen.getByRole("button", { name: "Editar pedido" }));
    expect(mocks.navigate).toHaveBeenCalledWith(`/pedidos/${order.id}`);
    expect(takeReturnOrigin(order.id)).toBe("/productos/cierre");
  });

  it("un pedido inexistente lo explica y ofrece volver a Inicio", () => {
    const state = fixtureState();
    mocks.state = state;
    render(<ToastProvider><OrderViewScreen orderId="order_nope" /></ToastProvider>);
    expect(screen.getByText(/Pedido no encontrado/i)).toBeTruthy();
  });
});

