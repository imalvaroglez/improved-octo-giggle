// @vitest-environment jsdom
// #524 — Ventas → Puntos de venta, first UI cut: the list with live
// pieces/valuation, point creation with pilot defaults, and the
// «Usar como surtido inicial» preview + trusted conversion call.
import { useEffect, useState } from "react";
import { matchRoute, navigate } from "../../lib/router";
import { todayIso } from "../../lib/dates";
import { resetListRestoreForTests } from "../../lib/listRestore";
import { describe, it, expect, beforeEach, vi } from "vitest";
import { render, screen, fireEvent, cleanup, within, waitFor, act } from "@testing-library/react";
import { PointNameTakenError } from "../../app/firebase/pointFunctions";
import { PointsOfSaleScreen } from "./PointsOfSaleScreen";
import { ToastProvider } from "../../design-system";
import { fixtureState } from "../../lib/testFixtures";
import type { Order, PointEntry, Product, Store } from "../../types";

const mocks = vi.hoisted(() => ({
  state: null as ReturnType<typeof fixtureState> | null,
  savePoint: vi.fn(),
  renamePoint: vi.fn(),
  convertOrderToFirstSurtido: vi.fn(),
  registerPointCut: vi.fn(),
  registerPointCutPayment: vi.fn(),
  correctPointCut: vi.fn(),
  stockPoint: vi.fn(),
  withdrawFromPoint: vi.fn(),
  annulPointCut: vi.fn(),
  deliverPointExhibitors: vi.fn(),
  confirmExhibitorCost: vi.fn(),
  withdrawPointExhibitors: vi.fn(),
  closes: [] as Array<{ period: string }>,
}));

vi.mock("../../app/firebase/firestoreData", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../app/firebase/firestoreData")>();
  return {
    ...actual,
    loadClosesForStore: vi.fn(async () => mocks.closes as never[]),
  };
});
vi.mock("../../app/StoreProvider", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../app/StoreProvider")>();
  return {
    ...actual,
    useStore: () => ({
      state: mocks.state,
      activeStore: mocks.state?.stores.find((s) => s.id === mocks.state?.activeStoreId) ?? null,
      savePoint: mocks.savePoint,
      renamePoint: mocks.renamePoint,
      convertOrderToFirstSurtido: mocks.convertOrderToFirstSurtido,
      registerPointCut: mocks.registerPointCut,
      registerPointCutPayment: mocks.registerPointCutPayment,
      correctPointCut: mocks.correctPointCut,
      stockPoint: mocks.stockPoint,
      withdrawFromPoint: mocks.withdrawFromPoint,
      annulPointCut: mocks.annulPointCut,
      deliverPointExhibitors: mocks.deliverPointExhibitors,
      confirmExhibitorCost: mocks.confirmExhibitorCost,
      withdrawPointExhibitors: mocks.withdrawPointExhibitors,
    }),
  };
});

const NOW = "2026-11-21T12:00:00.000Z";

function tieredStore(): Store {
  const store = { ...mocks.state!.stores[0] } as Store;
  store.type = "inventory_tiered";
  store.priceTiers = [
    { id: "t_retail", label: "Regular", order: 1 },
    { id: "t_girly", label: "Girly", order: 2 },
    { id: "t_iconic", label: "Iconic", order: 3 },
  ];
  store.defaultTierId = "t_retail";
  return store;
}

function plainProduct(): Product {
  return {
    id: "p1",
    storeId: "store_olivia",
    name: "Perfume Chanel Chance 100 ml",
    category: "perfume",
    isPublic: true,
    quantityOnHand: 4,
    cost: 400,
    prices: { t_retail: 950, t_girly: 780, t_iconic: 580 },
    createdAt: NOW,
    updatedAt: NOW,
  } as Product;
}

function variantProduct(): Product {
  return {
    ...plainProduct(),
    id: "p2",
    name: "Cartera de piel",
    category: "other",
    quantityOnHand: undefined,
    variants: [{ id: "v-cafe", color: "Café", quantityOnHand: 3, createdAt: NOW, updatedAt: NOW }],
  } as Product;
}

const orderDoc = (id: string, extra: Partial<Order> = {}): Order =>
  ({
    id,
    storeId: "store_olivia",
    customerId: "c1",
    customerName: "Lucía",
    items: [
      { productName: "Perfume Chanel Chance 100 ml", productId: "p1", quantity: 2, unitPrice: 950, subtotal: 1900, cost: 400, lineId: `${id}_L0` },
      { productName: "Cartera de piel", productId: "p2", variantId: "v-cafe", variantColor: "Café", quantity: 3, unitPrice: 680, subtotal: 2040, cost: 300, lineId: `${id}_L1` },
    ],
    deposit: 0,
    orderStatus: "confirmed",
    paymentStatus: "unpaid",
    createdAt: NOW,
    updatedAt: NOW,
    ...extra,
  }) as Order;

let state: ReturnType<typeof fixtureState>;

function RoutedPoints() {
  const [route, setRoute] = useState(() => matchRoute(window.location.pathname));
  useEffect(() => {
    const onPop = () => setRoute(matchRoute(window.location.pathname));
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);
  return <PointsOfSaleScreen openPointId={route.name === "admin" ? route.params.pointId ?? null : null} />;
}

function mount() {
  return render(
    <ToastProvider>
      <RoutedPoints />
    </ToastProvider>
  );
}

beforeEach(() => {
  resetListRestoreForTests();
  window.history.replaceState({}, "", "/ventas/puntos");
  state = fixtureState();
  mocks.state = state;
  state.stores[0] = tieredStore();
  state.products = [plainProduct(), variantProduct()];
  state.orders = [orderDoc("order-ok"), orderDoc("order-paid", { paymentsReceivedCents: 5000 })];
  mocks.savePoint.mockReset();
  mocks.savePoint.mockResolvedValue(undefined);
  mocks.renamePoint.mockReset();
  mocks.renamePoint.mockResolvedValue(true);
  mocks.convertOrderToFirstSurtido.mockReset();
  mocks.convertOrderToFirstSurtido.mockResolvedValue({ converted: true, entryCount: 2, units: 5 });
  mocks.registerPointCut.mockReset();
  mocks.registerPointCut.mockResolvedValue({ registered: true, corteId: "corte_x", totals: { netCents: 40000 } });
  mocks.registerPointCutPayment.mockReset();
  mocks.registerPointCutPayment.mockResolvedValue({ registered: true, amountCents: 40000 });
  mocks.correctPointCut.mockReset();
  mocks.correctPointCut.mockResolvedValue({ corrected: true, corteId: "corte_corr_n1", totals: { netCents: 108800 } });
  mocks.stockPoint.mockReset();
  mocks.stockPoint.mockResolvedValue({ stocked: true, entryCount: 1, units: 2 });
  mocks.withdrawFromPoint.mockReset();
  mocks.withdrawFromPoint.mockResolvedValue({ withdrawn: true, units: 1 });
  mocks.annulPointCut.mockReset();
  mocks.annulPointCut.mockResolvedValue({ registered: true });
  mocks.deliverPointExhibitors.mockReset();
  mocks.deliverPointExhibitors.mockResolvedValue({ delivered: true, pieces: 4 });
  mocks.confirmExhibitorCost.mockReset();
  mocks.confirmExhibitorCost.mockResolvedValue({ confirmed: 1 });
  mocks.withdrawPointExhibitors.mockReset();
  mocks.withdrawPointExhibitors.mockResolvedValue({ withdrawn: true, pieces: 1 });
  mocks.closes = [];
});

describe("Puntos de venta (#524 primer corte UI)", () => {
  it("tienda bajo pedido: explica que la función necesita inventario", () => {
    state.stores[0] = { ...tieredStore(), type: "on_demand" } as Store;
    mount();
    expect(screen.getByText("Los puntos de venta usan el inventario de tu tienda")).toBeTruthy();
  });

  it("lista vacía ofrece crear el primer punto; crear guarda con valores del piloto", async () => {
    mount();
    expect(screen.getByText("Aún no tienes puntos de venta")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Crear el primer punto" }));
    fireEvent.change(screen.getByLabelText(/Nombre del punto/), { target: { value: "Mostrador centro" } });
    fireEvent.click(screen.getByRole("button", { name: "Crear punto" }));
    await screen.findByText(/creado/i);
    expect(mocks.savePoint).toHaveBeenCalledTimes(1);
    const saved = mocks.savePoint.mock.calls[0][0];
    expect(saved.id).toMatch(/^store_olivia__/);
    expect(saved.storeId).toBe("store_olivia");
    expect(saved.active).toBe(true);
    expect(saved.commissionRate).toBe(0.2);
    expect(saved.priceTierId).toBe("t_retail");
  });

  it("la ficha vacía ofrece «Usar como surtido inicial»: los pedidos con cobros quedan deshabilitados con motivo", () => {
    state.points = [
      { id: "store_olivia__mostrador", storeId: "store_olivia", name: "Mostrador centro", active: true, createdAt: NOW, updatedAt: NOW },
    ];
    mount();
    fireEvent.click(screen.getByText("Mostrador centro"));
    fireEvent.click(screen.getByRole("button", { name: "Usar como surtido inicial" }));
    // El pedido limpio está habilitado; el pagado explica su impedimento.
    const paid = screen.getByText(/cobros registrados/).closest("button");
    expect(paid).toBeDisabled();
    expect(screen.getByText(/Listo para surtir/)).toBeTruthy();
  });

  it("vista previa y confirmación: entradas exactas y llamada al callable de confianza", async () => {
    state.points = [
      { id: "store_olivia__mostrador", storeId: "store_olivia", name: "Mostrador centro", active: true, createdAt: NOW, updatedAt: NOW },
    ];
    mount();
    fireEvent.click(screen.getByText("Mostrador centro"));
    fireEvent.click(screen.getByRole("button", { name: "Usar como surtido inicial" }));
    fireEvent.click(screen.getByText(/Listo para surtir/).closest("button") ?? screen.getByText(/Listo para surtir/));
    // Vista previa: piezas, variantes y totales del botón.
    expect(screen.getByText("Perfume Chanel Chance 100 ml")).toBeTruthy();
    expect(screen.getByText(/Café/)).toBeTruthy();
    expect(screen.getByRole("button", { name: /Surtir 5 piezas/ })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Surtir 5 piezas/ }));
    await screen.findByText(/Surtido inicial listo/i);
    expect(mocks.convertOrderToFirstSurtido).toHaveBeenCalledTimes(1);
    expect(mocks.convertOrderToFirstSurtido.mock.calls[0][0]).toMatchObject({
      storeId: "store_olivia",
      pointId: "store_olivia__mostrador",
      orderId: "order-ok",
    });
    expect(mocks.convertOrderToFirstSurtido.mock.calls[0][0].physicalDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("muestra dentro de la vista previa que una fecha de entrega pertenece a un mes cerrado y bloquea el surtido", async () => {
    state.points = [
      { id: "store_olivia__mostrador", storeId: "store_olivia", name: "Mostrador centro", active: true, createdAt: NOW, updatedAt: NOW },
    ];
    state.orders = [orderDoc("order-closed", {
      deliveries: [{ id: "d-closed", orderId: "order-closed", storeId: "store_olivia", deliveredAt: "2026-10-20", recordedAt: NOW, by: "u1", lines: [
        { productId: "p1", quantity: 2 }, { productId: "p2", variantId: "v-cafe", quantity: 3 },
      ] }],
    })];
    mocks.closes = [{ period: "2026-10" }];
    mount();
    fireEvent.click(screen.getByText("Mostrador centro"));
    fireEvent.click(screen.getByRole("button", { name: "Usar como surtido inicial" }));
    fireEvent.click(screen.getByText(/Listo para surtir/).closest("button") ?? screen.getByText(/Listo para surtir/));
    fireEvent.click(screen.getByRole("checkbox", { name: /quedaron en este punto para venderse después/ }));
    expect((await screen.findByRole("alert")).textContent).toContain("cerrado y autorizado");
    expect(screen.getByRole("button", { name: /Surtir 5 piezas/ })).toBeDisabled();
    expect(mocks.convertOrderToFirstSurtido).not.toHaveBeenCalled();
  });

  it("#568: pedido con entrega COMPLETA es elegible y la vista previa exige la confirmación de Fer", async () => {
    state.points = [
      { id: "store_olivia__mostrador", storeId: "store_olivia", name: "Mostrador centro", active: true, createdAt: NOW, updatedAt: NOW },
    ];
    // El escenario confirmado por el PO: las piezas del pedido quedaron en el
    // punto y su entrega está registrada completa (2 + 3 = las 5 del pedido).
    state.orders = [
      {
        ...orderDoc("order-ok"),
        deliveries: [
          {
            id: "dev1", orderId: "order-ok", storeId: "store_olivia", deliveredAt: "2026-11-20",
            recordedAt: NOW, by: "fer",
            lines: [
              { productId: "p1", quantity: 2 },
              { productId: "p2", variantId: "v-cafe", quantity: 3 },
            ],
          },
        ],
      } as Order,
    ];
    mount();
    fireEvent.click(screen.getByText("Mostrador centro"));
    fireEvent.click(screen.getByRole("button", { name: "Usar como surtido inicial" }));
    const candidato = screen.getByText(/order-ok|Listo para surtir/).closest("button") ?? screen.getByText(/Listo para surtir/);
    expect(candidato).not.toBeDisabled();
    fireEvent.click(screen.getByText(/Listo para surtir/).closest("button") ?? screen.getByText(/Listo para surtir/));
    // Conciliación visible: entregas registradas, una sola cuenta, historial.
    expect(screen.getByText(/registra entregas \(5 piezas\)/)).toBeTruthy();
    expect(document.body.textContent).toContain("el saldo del pedido y sus cobros se conservan");
    expect(document.body.textContent).not.toContain("El pedido deja de contar como comprometido y por cobrar");
    expect(screen.getByText(/cada pieza se cuenta una sola vez/)).toBeTruthy();
    expect(screen.getByText(/historial de entregas queda consultable/)).toBeTruthy();
    // La confirmación explícita gobierna el guardado: sin ella, el botón no
    // se puede siquiera pulsar y el callable NO se llama.
    const surtir = screen.getByRole("button", { name: /Surtir 5 piezas/ });
    expect(surtir).toBeDisabled();
    const confirmacion = screen.getByRole("checkbox", { name: /quedaron en este punto para venderse después/ });
    fireEvent.click(confirmacion);
    expect(screen.getByRole("button", { name: /Surtir 5 piezas/ })).not.toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: /Surtir 5 piezas/ }));
    await screen.findByText(/Surtido inicial listo/i);
    expect(mocks.convertOrderToFirstSurtido).toHaveBeenCalledTimes(1);
    expect(mocks.convertOrderToFirstSurtido.mock.calls[0][0]).toMatchObject({
      orderId: "order-ok",
      piecesStayedAtPoint: true,
    });
  });

  it("#568 (contrato 28-nov): pedido «Entregado» con registro completo aparece en el selector y se surte confirmado", async () => {
    state.points = [
      { id: "store_olivia__mostrador", storeId: "store_olivia", name: "Mostrador centro", active: true, createdAt: NOW, updatedAt: NOW },
    ];
    // El flujo real de Pedidos: al registrar la última pieza el pedido queda
    // «Entregado» — y aun así Fer puede incorporarlo al punto.
    state.orders = [
      {
        ...orderDoc("order-flujo", { orderStatus: "delivered" }),
        deliveries: [
          {
            id: "dev1", orderId: "order-flujo", storeId: "store_olivia", deliveredAt: "2026-11-20",
            recordedAt: NOW, by: "fer",
            lines: [
              { productId: "p1", quantity: 2 },
              { productId: "p2", variantId: "v-cafe", quantity: 3 },
            ],
          },
        ],
      } as Order,
    ];
    mount();
    fireEvent.click(screen.getByText("Mostrador centro"));
    fireEvent.click(screen.getByRole("button", { name: "Usar como surtido inicial" }));
    expect(screen.getByText(/Listo para surtir/)).toBeTruthy();
    fireEvent.click(screen.getByText(/Listo para surtir/).closest("button") ?? screen.getByText(/Listo para surtir/));
    fireEvent.click(screen.getByRole("checkbox", { name: /quedaron en este punto para venderse después/ }));
    fireEvent.click(screen.getByRole("button", { name: /Surtir 5 piezas/ }));
    await screen.findByText(/Surtido inicial listo/i);
    expect(mocks.convertOrderToFirstSurtido).toHaveBeenCalledTimes(1);
    expect(mocks.convertOrderToFirstSurtido.mock.calls[0][0]).toMatchObject({
      orderId: "order-flujo",
      piecesStayedAtPoint: true,
    });
  });

  it("#568 UX: el resumen conserva completo el nombre de una pieza larga", () => {
    const longName = "Collar de plata 925 con dije trabajado y cierre ajustable";
    state.points = [
      { id: "store_olivia__mostrador", storeId: "store_olivia", name: "Mostrador centro", active: true, createdAt: NOW, updatedAt: NOW },
    ];
    state.orders = [orderDoc("order-long-name", {
      orderStatus: "delivered",
      items: [{ lineId: "long-line", productId: "p1", productName: longName, quantity: 2, unitPrice: 950, subtotal: 1900, cost: 400 }],
    })];
    mount();
    fireEvent.click(screen.getByText("Mostrador centro"));
    fireEvent.click(screen.getByRole("button", { name: "Usar como surtido inicial" }));
    fireEvent.click(screen.getByText(/Listo para surtir/).closest("button") ?? screen.getByText(/Listo para surtir/));
    const preview = screen.getByRole("dialog", { name: "Vista previa del surtido inicial" });
    expect(preview.className.split(/\s+/)).toContain(["max", "w", "3xl"].join("-"));
    const name = screen.getByText(longName, { exact: true });
    expect(name).toHaveClass("basis-full");
    expect(name).not.toHaveClass("truncate");
  });

  it("#568 r2: un pedido «Entregado» sin historial también exige confirmación de destino", async () => {
    state.points = [
      { id: "store_olivia__mostrador", storeId: "store_olivia", name: "Mostrador centro", active: true, createdAt: NOW, updatedAt: NOW },
    ];
    state.orders = [orderDoc("order-delivered-no-ledger", { orderStatus: "delivered" }) as Order];
    mount();
    fireEvent.click(screen.getByText("Mostrador centro"));
    fireEvent.click(screen.getByRole("button", { name: "Usar como surtido inicial" }));
    fireEvent.click(screen.getByText(/Listo para surtir/).closest("button") ?? screen.getByText(/Listo para surtir/));
    expect(screen.getByText(/Entregado» sin registro de entregas/)).toBeTruthy();
    const surtir = screen.getByRole("button", { name: /Surtir 5 piezas/ });
    expect(surtir).toBeDisabled();
    fireEvent.click(screen.getByRole("checkbox", { name: /quedaron en este punto para venderse después/ }));
    expect(screen.getByRole("button", { name: /Surtir 5 piezas/ })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: /Surtir 5 piezas/ }));
    await screen.findByText(/Surtido inicial listo/i);
    expect(mocks.convertOrderToFirstSurtido.mock.calls[0][0]).toMatchObject({
      orderId: "order-delivered-no-ledger",
      piecesStayedAtPoint: true,
    });
  });

  it("#568 (contrato 28-nov): cancelar la confirmación devuelve el guardado a deshabilitado (regresión #524 intacta)", () => {
    state.points = [
      { id: "store_olivia__mostrador", storeId: "store_olivia", name: "Mostrador centro", active: true, createdAt: NOW, updatedAt: NOW },
    ];
    state.orders = [
      {
        ...orderDoc("order-ok"),
        deliveries: [
          {
            id: "dev1", orderId: "order-ok", storeId: "store_olivia", deliveredAt: "2026-11-20",
            recordedAt: NOW, by: "fer",
            lines: [
              { productId: "p1", quantity: 2 },
              { productId: "p2", variantId: "v-cafe", quantity: 3 },
            ],
          },
        ],
      } as Order,
    ];
    mount();
    fireEvent.click(screen.getByText("Mostrador centro"));
    fireEvent.click(screen.getByRole("button", { name: "Usar como surtido inicial" }));
    fireEvent.click(screen.getByText(/Listo para surtir/).closest("button") ?? screen.getByText(/Listo para surtir/));
    const confirmacion = screen.getByRole("checkbox", { name: /quedaron en este punto para venderse después/ });
    fireEvent.click(confirmacion);
    fireEvent.click(confirmacion); // Fer lo repiensa: desmarca.
    expect(screen.getByRole("button", { name: /Surtir 5 piezas/ })).toBeDisabled();
    expect(mocks.convertOrderToFirstSurtido).not.toHaveBeenCalled();
  });

  it("#568: pedido con entrega PARCIAL explica el bloqueo y la salida", () => {
    state.points = [
      { id: "store_olivia__mostrador", storeId: "store_olivia", name: "Mostrador centro", active: true, createdAt: NOW, updatedAt: NOW },
    ];
    state.orders = [
      {
        ...orderDoc("order-ok"),
        deliveries: [
          {
            id: "dev1", orderId: "order-ok", storeId: "store_olivia", deliveredAt: "2026-11-20",
            recordedAt: NOW, by: "fer",
            lines: [{ productId: "p1", quantity: 1 }],
          },
        ],
      } as Order,
    ];
    mount();
    fireEvent.click(screen.getByText("Mostrador centro"));
    fireEvent.click(screen.getByRole("button", { name: "Usar como surtido inicial" }));
    expect(screen.getByText(/4 piezas por registrar su entrega/)).toBeTruthy();
    expect(screen.getByText(/pendiente de Producto/)).toBeTruthy();
    expect(mocks.convertOrderToFirstSurtido).not.toHaveBeenCalled();
  });

  it("crear con el nombre anterior de un punto usa una identidad distinta", async () => {
    const existingId = "store_olivia__mostrador-centro";
    state.points = [{ id: existingId, storeId: "store_olivia", name: "Mostrador principal",
      active: true, commissionRate: 0.3, createdAt: NOW, updatedAt: NOW }];
    mount();
    fireEvent.click(screen.getByRole("button", { name: "+ Nuevo punto" }));
    fireEvent.change(screen.getByLabelText("Nombre del punto"), { target: { value: "Mostrador centro" } });
    fireEvent.click(screen.getByRole("button", { name: "Crear punto" }));
    await screen.findByText(/creado/i);
    expect(mocks.savePoint).toHaveBeenCalledWith(expect.objectContaining({
      id: expect.stringMatching(/^store_olivia__/), name: "Mostrador centro",
    }));
    expect(mocks.savePoint.mock.calls[0][0].id).not.toBe(existingId);
  });

  it("#581: renombrar el punto desde la ficha — mismo punto, sin movimientos nuevos", async () => {
    state.points = [
      { id: "store_olivia__mostrador", storeId: "store_olivia", name: "Mostrador centro", active: true, commissionRate: 0.2, createdAt: NOW, updatedAt: NOW },
    ];
    mount();
    fireEvent.click(screen.getByText("Mostrador centro"));
    fireEvent.click(screen.getByRole("button", { name: "Editar punto" }));
    // Guardar deshabilitado sin cambio.
    expect(screen.getByRole("button", { name: "Guardar" })).toBeDisabled();
    fireEvent.change(screen.getByLabelText(/Nombre del punto/), { target: { value: "Mostrador principal" } });
    expect(screen.getByRole("button", { name: "Guardar" })).toBeEnabled();
    // La explicación de que no genera movimientos está a la vista ANTES de guardar.
    expect(screen.getByText(/no genera movimientos ni importes/i)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Guardar" }));
    await screen.findByText(/Punto renombrado/i);
    expect(mocks.renamePoint).toHaveBeenCalledWith({
      pointId: "store_olivia__mostrador", storeId: "store_olivia",
      expectedName: "Mostrador centro", name: "Mostrador principal",
    });
    expect(mocks.savePoint).not.toHaveBeenCalled();
    // Renaming only changes identity: no movement callable runs.
    for (const movement of [mocks.registerPointCut, mocks.registerPointCutPayment, mocks.correctPointCut, mocks.stockPoint,
      mocks.withdrawFromPoint, mocks.annulPointCut, mocks.deliverPointExhibitors, mocks.confirmExhibitorCost,
      mocks.withdrawPointExhibitors, mocks.convertOrderToFirstSurtido]) {
      expect(movement).not.toHaveBeenCalled();
    }
  });

  it("#611: al cambiar de punto se reinician la fecha de exhibidores, la marca de apertura y el medio de cobro", async () => {
    state.points = [
      { id: "store_olivia__mostrador", storeId: "store_olivia", name: "Mostrador centro", active: true, commissionRate: 0.2, createdAt: NOW, updatedAt: NOW },
      { id: "store_olivia__vitrina", storeId: "store_olivia", name: "Vitrina", active: true, commissionRate: 0.2, createdAt: NOW, updatedAt: NOW },
    ];
    state.pointOperations = [
      {
        id: "corte_previo", storeId: "store_olivia", pointId: "store_olivia__mostrador", kind: "corte" as const,
        status: "pendiente_de_cobro" as const, effectiveDate: "2026-11-21", confirmedBy: "u1", confirmedAt: NOW,
        totals: { grossSaleCents: 50000, commissionCents: 10000, netCents: 40000, soldCostCents: 25000, pendingCostUnits: 0, writeOffCostCents: 0, writeOffPendingUnits: 0, resultCents: 15000, remainingUnits: 4 },
      },
    ];
    mount();
    fireEvent.click(screen.getByText("Mostrador centro"));
    // Captura de exhibidores con fecha y marca propias.
    fireEvent.click(screen.getByRole("tab", { name: "Exhibidores" }));
    fireEvent.click(screen.getByRole("button", { name: "Registrar entrega" }));
    fireEvent.change(screen.getByLabelText("Fecha de entrega"), { target: { value: "2026-11-15" } });
    fireEvent.click(screen.getByRole("checkbox", { name: /Entrega de apertura/ }));
    fireEvent.click(within(screen.getByRole("dialog", { name: /entrega/i })).getByRole("button", { name: "Cancelar" }));
    // Medio de cobro distinto del habitual.
    fireEvent.click(screen.getByRole("tab", { name: "Cortes" }));
    fireEvent.click(screen.getByRole("button", { name: "Registrar cobro" }));
    fireEvent.change(within(screen.getByRole("dialog", { name: "Registrar cobro del corte" })).getByLabelText("Medio"), { target: { value: "transfer" } });
    fireEvent.click(within(screen.getByRole("dialog", { name: "Registrar cobro del corte" })).getByRole("button", { name: "Cancelar" }));

    // Otro punto y de regreso: las tres capturas vuelven a sus valores por defecto.
    fireEvent.click(screen.getByRole("button", { name: "Volver a puntos" }));
    await screen.findByLabelText("Buscar puntos");
    fireEvent.click(screen.getByText("Vitrina"));
    fireEvent.click(screen.getByRole("button", { name: "Volver a puntos" }));
    await screen.findByLabelText("Buscar puntos");
    fireEvent.click(screen.getByText("Mostrador centro"));

    fireEvent.click(screen.getByRole("tab", { name: "Exhibidores" }));
    fireEvent.click(screen.getByRole("button", { name: "Registrar entrega" }));
    expect(screen.getByLabelText("Fecha de entrega")).toHaveValue(todayIso());
    expect(screen.getByRole("checkbox", { name: /Entrega de apertura/ })).not.toBeChecked();
    fireEvent.click(within(screen.getByRole("dialog", { name: /entrega/i })).getByRole("button", { name: "Cancelar" }));
    fireEvent.click(screen.getByRole("tab", { name: "Cortes" }));
    fireEvent.click(screen.getByRole("button", { name: "Registrar cobro" }));
    expect(within(screen.getByRole("dialog", { name: "Registrar cobro del corte" })).getByLabelText("Medio")).toHaveValue("cash");
  });

  it("#611: un segundo rechazo con el mismo motivo devuelve el foco al nombre", async () => {
    state.points = [{ id: "store_olivia__mostrador", storeId: "store_olivia", name: "Mostrador centro",
      active: true, commissionRate: 0.2, createdAt: NOW, updatedAt: NOW }];
    mocks.renamePoint.mockRejectedValue(new PointNameTakenError());
    mount();
    fireEvent.click(screen.getByText("Mostrador centro"));
    fireEvent.click(screen.getByRole("button", { name: "Editar punto" }));
    const campo = screen.getByLabelText(/Nombre del punto/);
    fireEvent.change(campo, { target: { value: "Mostrador principal" } });
    fireEvent.click(screen.getByRole("button", { name: "Guardar" }));
    expect(await screen.findByText(/Ya existe un punto activo con ese nombre/i)).toBeInTheDocument();
    expect(campo).toHaveFocus();
    // El guardado deshabilita el campo; al volver, el mismo motivo no deja el foco en el documento.
    fireEvent.click(screen.getByRole("button", { name: "Guardar" }));
    await waitFor(() => expect(mocks.renamePoint).toHaveBeenCalledTimes(2));
    expect(await screen.findByText(/Ya existe un punto activo con ese nombre/i)).toBeInTheDocument();
    expect(campo).toHaveFocus();
  });

  it("#611: al reabrir «Nuevo punto» no queda un motivo viejo tras crear con éxito", async () => {
    mount();
    mocks.savePoint.mockRejectedValueOnce(new Error("network down"));
    fireEvent.click(screen.getByRole("button", { name: "+ Nuevo punto" }));
    fireEvent.change(screen.getByLabelText("Nombre del punto"), { target: { value: "Mostrador centro" } });
    fireEvent.click(screen.getByRole("button", { name: "Crear punto" }));
    expect(await screen.findByText(/No se pudo crear el punto de venta/i)).toBeInTheDocument();
    mocks.savePoint.mockResolvedValueOnce(undefined);
    fireEvent.click(screen.getByRole("button", { name: "Crear punto" }));
    await screen.findByText(/creado/i);
    fireEvent.click(screen.getByRole("button", { name: "+ Nuevo punto" }));
    const campo = screen.getByLabelText("Nombre del punto");
    expect(campo).toHaveValue("");
    expect(screen.queryByText(/No se pudo crear el punto de venta/i)).toBeNull();
    expect(campo.getAttribute("aria-invalid")).toBeNull();
  });

  it("#612: Enter dentro del nombre guarda en «Nuevo punto» con las mismas guardas", async () => {
    mount();
    fireEvent.click(screen.getByRole("button", { name: "Crear el primer punto" }));
    const campo = screen.getByLabelText(/Nombre del punto/);
    // Enter con el nombre vacío no envía: misma guarda que el botón.
    fireEvent.keyDown(campo, { key: "Enter" });
    expect(mocks.savePoint).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog", { name: "Nuevo punto de venta" })).toBeInTheDocument();
    fireEvent.change(campo, { target: { value: "Mostrador centro" } });
    fireEvent.keyDown(campo, { key: "Enter" });
    await screen.findByText(/creado/i);
    expect(mocks.savePoint).toHaveBeenCalledTimes(1);
    expect(mocks.savePoint.mock.calls[0][0]).toMatchObject({ name: "Mostrador centro" });
  });

  it("#612: Enter en «Editar punto» renombra; el rechazo conserva texto y foco dentro del diálogo", async () => {
    state.points = [{ id: "store_olivia__vitrina", storeId: "store_olivia", name: "Vitrina centro",
      active: true, createdAt: NOW, updatedAt: NOW }];
    mocks.renamePoint.mockRejectedValueOnce(new PointNameTakenError());
    mount();
    fireEvent.click(screen.getByText("Vitrina centro"));
    fireEvent.click(screen.getByRole("button", { name: "Editar punto" }));
    const campo = screen.getByLabelText(/Nombre del punto/);
    // Sin cambio, Enter no envía.
    fireEvent.keyDown(campo, { key: "Enter" });
    expect(mocks.renamePoint).not.toHaveBeenCalled();
    fireEvent.change(campo, { target: { value: "Vitrina norte" } });
    fireEvent.keyDown(campo, { key: "Enter" });
    expect(await screen.findByText(/Ya existe un punto activo con ese nombre/i)).toBeInTheDocument();
    expect(campo).toHaveValue("Vitrina norte");
    expect(campo).toHaveFocus();
    expect(screen.getByRole("dialog", { name: "Editar punto" })).toBeInTheDocument();
    // Corregido, Enter vuelve a guardar.
    mocks.renamePoint.mockResolvedValueOnce(true);
    fireEvent.change(campo, { target: { value: "Vitrina norte 2" } });
    fireEvent.keyDown(campo, { key: "Enter" });
    await screen.findByText(/Punto renombrado/i);
    expect(mocks.renamePoint).toHaveBeenCalledTimes(2);
  });

  it("si otra sesión cambió el nombre, no se guarda y se explica qué hacer", async () => {
    state.points = [{ id: "store_olivia__vitrina", storeId: "store_olivia", name: "Vitrina centro",
      active: true, createdAt: NOW, updatedAt: NOW }];
    mocks.renamePoint.mockResolvedValueOnce(false);
    mount();
    fireEvent.click(screen.getByText("Vitrina centro"));
    fireEvent.click(screen.getByRole("button", { name: "Editar punto" }));
    fireEvent.change(screen.getByLabelText(/Nombre del punto/), { target: { value: "Vitrina norte" } });
    // Meanwhile another session renamed the point and the listener refreshed the ficha.
    state.points = state.points.map((point) => ({ ...point, name: "Vitrina de otra" }));
    fireEvent.click(screen.getByRole("button", { name: "Guardar" }));

    expect(await screen.findByText(/Otra sesión cambió el nombre/)).toBeInTheDocument();
    expect(screen.getByRole("dialog", { name: "Editar punto" })).toBeInTheDocument();
    expect(screen.getByLabelText(/Nombre del punto/)).toHaveValue("Vitrina norte");
    expect(screen.getByLabelText(/Nombre del punto/)).toHaveFocus();
    expect(screen.getByRole("heading", { name: "Vitrina de otra" })).toBeInTheDocument();
    expect(mocks.renamePoint).toHaveBeenCalledTimes(1);
  });

  it("el motivo del rechazo se lee dentro del diálogo, junto al nombre", async () => {
    state.points = [
      { id: "store_olivia__vitrina", storeId: "store_olivia", name: "Vitrina centro", active: true, createdAt: NOW, updatedAt: NOW },
      { id: "store_olivia__mostrador", storeId: "store_olivia", name: "Mostrador sur", active: true, createdAt: NOW, updatedAt: NOW },
    ];
    mocks.savePoint.mockRejectedValueOnce(new PointNameTakenError());
    mount();
    fireEvent.click(screen.getByRole("button", { name: "+ Nuevo punto" }));
    fireEvent.change(screen.getByLabelText("Nombre del punto"), { target: { value: "Vitrina centro" } });
    fireEvent.click(screen.getByRole("button", { name: "Crear punto" }));

    const creation = await screen.findByRole("dialog", { name: "Nuevo punto de venta" });
    expect(within(creation).getByText("Ya existe un punto activo con ese nombre.")).toBeInTheDocument();
    expect(within(creation).getByLabelText(/Nombre del punto/)).toHaveAttribute("aria-invalid", "true");
    // The refusal sends the focus back to the name so it can be corrected.
    expect(within(creation).getByLabelText(/Nombre del punto/)).toHaveFocus();
    // Writing again clears the reason.
    fireEvent.change(within(creation).getByLabelText(/Nombre del punto/), { target: { value: "Caja" } });
    expect(within(creation).queryByText("Ya existe un punto activo con ese nombre.")).toBeNull();
    fireEvent.click(within(creation).getByRole("button", { name: "Cancelar" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Nuevo punto de venta" })).toBeNull());

    mocks.renamePoint.mockRejectedValueOnce(new PointNameTakenError());
    fireEvent.click(screen.getByText("Vitrina centro"));
    fireEvent.click(screen.getByRole("button", { name: "Editar punto" }));
    const edition = screen.getByRole("dialog", { name: "Editar punto" });
    fireEvent.change(within(edition).getByLabelText(/Nombre del punto/), { target: { value: "Mostrador sur" } });
    fireEvent.click(within(edition).getByRole("button", { name: "Guardar" }));

    expect(await within(edition).findByText("Ya existe un punto activo con ese nombre.")).toBeInTheDocument();
    expect(within(edition).getByLabelText(/Nombre del punto/)).toHaveAttribute("aria-invalid", "true");
    expect(within(edition).getByLabelText(/Nombre del punto/)).toHaveFocus();
  });

  it("un rechazo del servidor con motivo se muestra tal cual dentro del diálogo", async () => {
    mocks.renamePoint.mockRejectedValueOnce(
      Object.assign(new Error("Otro cambio de puntos está en curso. Espera un momento y vuelve a intentar."), { code: "functions/aborted" }));
    state.points = [{ id: "store_olivia__vitrina", storeId: "store_olivia", name: "Vitrina centro",
      active: true, createdAt: NOW, updatedAt: NOW }];
    mount();
    fireEvent.click(screen.getByText("Vitrina centro"));
    fireEvent.click(screen.getByRole("button", { name: "Editar punto" }));
    const dialog = screen.getByRole("dialog", { name: "Editar punto" });
    fireEvent.change(within(dialog).getByLabelText(/Nombre del punto/), { target: { value: "Vitrina norte" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar" }));

    expect(await within(dialog).findByText(/Otro cambio de puntos está en curso/)).toBeInTheDocument();
  });

  it("un nombre sólo con caracteres invisibles no se puede crear ni guardar", async () => {
    state.points = [{ id: "store_olivia__vitrina", storeId: "store_olivia", name: "Vitrina centro",
      active: true, createdAt: NOW, updatedAt: NOW }];
    mount();
    fireEvent.click(screen.getByRole("button", { name: "+ Nuevo punto" }));
    fireEvent.change(screen.getByLabelText("Nombre del punto"), { target: { value: "\u200B" } });
    expect(screen.getByRole("button", { name: "Crear punto" })).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Nombre del punto"), { target: { value: "Vitrina\u200Bnorte" } });
    expect(screen.getByRole("button", { name: "Crear punto" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Cancelar" }));
    await waitFor(() => expect(screen.queryByLabelText("Nombre del punto")).toBeNull());

    fireEvent.click(screen.getByText("Vitrina centro"));
    fireEvent.click(screen.getByRole("button", { name: "Editar punto" }));
    fireEvent.change(screen.getByLabelText(/Nombre del punto/), { target: { value: " \u00AD\u200B " } });
    expect(screen.getByRole("button", { name: "Guardar" })).toBeDisabled();
    expect(mocks.savePoint).not.toHaveBeenCalled();
    expect(mocks.renamePoint).not.toHaveBeenCalled();
  });

  it("renombrar a un nombre ocupado deja abierto el diálogo y conserva la captura", async () => {
    state.points = [{ id: "store_olivia__p", storeId: "store_olivia", name: "Vitrina centro",
      active: true, createdAt: NOW, updatedAt: NOW }];
    mocks.renamePoint.mockRejectedValueOnce(new PointNameTakenError());
    mount();
    fireEvent.click(screen.getByText("Vitrina centro"));
    fireEvent.click(screen.getByRole("button", { name: "Editar punto" }));
    const field = screen.getByLabelText(/Nombre del punto/);
    fireEvent.change(field, { target: { value: "Vitrina norte" } });
    fireEvent.click(screen.getByRole("button", { name: "Guardar" }));

    expect(await screen.findByText(/Ya existe un punto activo/)).toBeInTheDocument();
    expect(screen.getByRole("dialog", { name: "Editar punto" })).toBeInTheDocument();
    expect(field).toHaveValue("Vitrina norte");
  });

  it("bloquea el cierre del diálogo mientras el renombre se guarda", () => {
    state.points = [{ id: "store_olivia__p", storeId: "store_olivia", name: "Vitrina centro",
      active: true, createdAt: NOW, updatedAt: NOW }];
    mocks.renamePoint.mockReturnValueOnce(new Promise(() => {}));
    mount();
    fireEvent.click(screen.getByText("Vitrina centro"));
    fireEvent.click(screen.getByRole("button", { name: "Editar punto" }));
    fireEvent.change(screen.getByLabelText(/Nombre del punto/), { target: { value: "Otro nombre" } });
    fireEvent.click(screen.getByRole("button", { name: "Guardar" }));

    expect(screen.getByRole("button", { name: "Cancelar" })).toBeDisabled();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.getByRole("dialog", { name: "Editar punto" })).toBeInTheDocument();
  });

  it("reintentar la captura después de un error conserva la identidad del alta", async () => {
    mocks.savePoint.mockRejectedValueOnce(new Error("unavailable"));
    mount();
    fireEvent.click(screen.getByRole("button", { name: "+ Nuevo punto" }));
    fireEvent.change(screen.getByLabelText("Nombre del punto"), { target: { value: "Vitrina centro" } });
    fireEvent.click(screen.getByRole("button", { name: "Crear punto" }));
    await screen.findByText(/No se pudo crear/);
    fireEvent.click(screen.getByRole("button", { name: "Crear punto" }));
    await screen.findByText(/creado/i);
    expect(mocks.savePoint.mock.calls[0][0].id).toBe(mocks.savePoint.mock.calls[1][0].id);
  });

  it("el alta muestra el nombre ocupado y conserva la captura", async () => {
    mocks.savePoint.mockRejectedValueOnce(new PointNameTakenError());
    state.points = [{ id: "store_olivia__point_exists", storeId: "store_olivia", name: "Vitrina centro",
      active: true, createdAt: NOW, updatedAt: NOW }];
    mount();
    fireEvent.click(screen.getByRole("button", { name: "+ Nuevo punto" }));
    fireEvent.change(screen.getByLabelText("Nombre del punto"), { target: { value: "vitrina centro" } });
    fireEvent.click(screen.getByRole("button", { name: "Crear punto" }));

    expect(await screen.findByText(/Ya existe un punto activo/)).toBeInTheDocument();
    expect(screen.getByLabelText(/Nombre del punto/)).toHaveValue("vitrina centro");
    expect(mocks.savePoint).toHaveBeenCalledOnce();
  });

  it("#581: cancelar el renombre no toca el punto", async () => {
    state.points = [
      { id: "store_olivia__mostrador", storeId: "store_olivia", name: "Mostrador centro", active: true, createdAt: NOW, updatedAt: NOW },
    ];
    mount();
    fireEvent.click(screen.getByText("Mostrador centro"));
    fireEvent.click(screen.getByRole("button", { name: "Editar punto" }));
    fireEvent.change(screen.getByLabelText(/Nombre del punto/), { target: { value: "Otro" } });
    fireEvent.click(screen.getByRole("button", { name: "Cancelar" }));
    await waitFor(() => expect(screen.queryByLabelText("Nombre del punto")).toBeNull());
    expect(mocks.renamePoint).not.toHaveBeenCalled();
  });

  it("un punto con entradas muestra piezas y valores; el costo pendiente se nombra", () => {
    state.points = [
      { id: "store_olivia__mostrador", storeId: "store_olivia", name: "Mostrador centro", active: true, createdAt: NOW, updatedAt: NOW },
    ];
    const entry = (over: Partial<PointEntry> = {}): PointEntry =>
      ({
        id: "pe1",
        storeId: "store_olivia",
        pointId: "store_olivia__mostrador",
        productId: "p1",
        productName: "Perfume Chanel Chance 100 ml",
        entryDate: "2026-11-21",
        quantity: 5,
        consumedQty: 2,
        markedPriceCents: 95000,
        unitCostCents: 40000,
        createdAt: NOW,
        updatedAt: NOW,
        ...over,
      }) as PointEntry;
    state.pointEntries = [entry(), entry({ id: "pe2", unitCostCents: undefined, productId: "p2", productName: "Cartera de piel", variantColor: "Café" })];
    mount();
    expect(screen.getByText("6 piezas")).toBeTruthy(); // 2 entradas × (5 − 2) restantes
    expect(screen.getByText(/Valor al precio marcado/)).toBeTruthy();
    fireEvent.click(screen.getByText("Mostrador centro"));
    expect(screen.getAllByText(/costo pendiente/).length).toBeGreaterThan(0);
    // #574: una por entrada en cada presentación (tabla de escritorio + renglón móvil).
    expect(screen.getAllByText(/3 de 5/).length).toBe(4);
  });
});

describe("#524 review: candidatos con escala, búsqueda y fecha real", () => {
  function withPoint() {
    state.points = [
      { id: "store_olivia__mostrador", storeId: "store_olivia", name: "Mostrador centro", active: true, createdAt: NOW, updatedAt: NOW },
    ];
  }

  it("los pedidos ya convertidos no aparecen como candidatos (el conjunto no crece)", () => {
    withPoint();
    state.orders = [orderDoc("order-ok"), orderDoc("order-done", { convertedToPointId: "store_olivia__mostrador" })];
    mount();
    fireEvent.click(screen.getByText("Mostrador centro"));
    fireEvent.click(screen.getByRole("button", { name: "Usar como surtido inicial" }));
    expect(screen.getByText("1 pedido(s) disponible(s)")).toBeTruthy();
    expect(screen.queryByText("Ya convertido")).toBeNull();
  });

  it("la búsqueda por clienta filtra los candidatos", () => {
    withPoint();
    state.orders = [
      orderDoc("order-a", { customerName: "Lucía", createdAt: "2026-11-20T10:00:00.000Z" }),
      orderDoc("order-b", { customerName: "María", createdAt: "2026-11-21T10:00:00.000Z" }),
    ];
    mount();
    fireEvent.click(screen.getByText("Mostrador centro"));
    fireEvent.click(screen.getByRole("button", { name: "Usar como surtido inicial" }));
    expect(screen.getByText("2 pedido(s) disponible(s)")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Buscar"), { target: { value: "maría" } });
    expect(screen.getByText("1 pedido(s) disponible(s)")).toBeTruthy();
    expect(screen.getByText(/María/)).toBeTruthy();
    expect(screen.queryByText(/Lucía/)).toBeNull();
  });

  it("una fecha física que no es fecha real deshabilita la confirmación", () => {
    withPoint();
    mount();
    fireEvent.click(screen.getByText("Mostrador centro"));
    fireEvent.click(screen.getByRole("button", { name: "Usar como surtido inicial" }));
    fireEvent.click(screen.getByText(/Listo para surtir/).closest("button") ?? screen.getByText(/Listo para surtir/));
    fireEvent.change(screen.getByLabelText("Fecha física de entrega"), { target: { value: "2026-13-99" } });
    expect(screen.getByRole("button", { name: /Surtir 5 piezas/ })).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Fecha física de entrega"), { target: { value: "2026-11-21" } });
    expect(screen.getByRole("button", { name: /Surtir 5 piezas/ })).toBeEnabled();
  });
});

describe("#524 corte en la ficha: captura, resumen vivo y cobro diferido", () => {
  const ISSUE_ENTRY: PointEntry = {
    id: "pe1", storeId: "store_olivia", pointId: "store_olivia__mostrador", productId: "p1",
    productName: "Reloj Citizen", entryDate: "2026-11-01", quantity: 10, consumedQty: 0,
    markedPriceCents: 10000, unitCostCents: 5000, createdAt: NOW, updatedAt: NOW,
  };

  function withPointAndStock() {
    state.points = [
      { id: "store_olivia__mostrador", storeId: "store_olivia", name: "Mostrador centro", active: true, commissionRate: 0.2, createdAt: NOW, updatedAt: NOW },
    ];
    state.pointEntries = [ISSUE_ENTRY];
  }

  it("el ejemplo de la issue en vivo: vender 5 y dar de baja 1 con 20% muestra el resumen exacto y llama al callable", async () => {
    withPointAndStock();
    mount();
    fireEvent.click(screen.getByText("Mostrador centro"));
    fireEvent.click(screen.getByRole("button", { name: "Registrar corte" }));
    fireEvent.change(screen.getByLabelText("Vendidas"), { target: { value: "5" } });
    fireEvent.click(screen.getByRole("button", { name: "+ Agregar baja" }));
    fireEvent.change(screen.getByLabelText("Cantidad"), { target: { value: "1" } });
    fireEvent.change(screen.getByLabelText("Motivo"), { target: { value: "Pieza perdida" } });
    // Resumen vivo con las cifras de la issue.
    expect(screen.getByText("Venta bruta").closest("div")?.textContent).toContain("500");
    expect(screen.getByText(/Neto a cobrar/).closest("div")?.textContent).toContain("400");
    expect(screen.getByText(/Resultado del corte/).closest("div")?.textContent).toContain("100");
    expect(screen.getByText(/Quedan 4 piezas/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Registrar corte" }));
    await screen.findByText(/Corte registrado/i);
    expect(mocks.registerPointCut).toHaveBeenCalledTimes(1);
    expect(mocks.registerPointCut.mock.calls[0][0]).toMatchObject({
      storeId: "store_olivia",
      pointId: "store_olivia__mostrador",
      commissionRate: 0.2,
      lines: [{ productId: "p1", markedPriceCents: 10000, soldQty: 5 }],
      writeOffs: [{ productId: "p1", markedPriceCents: 10000, qty: 1, reason: "Pieza perdida" }],
    });
  });

  it("vender más de lo disponible bloquea el registro y explica", () => {
    withPointAndStock();
    mount();
    fireEvent.click(screen.getByText("Mostrador centro"));
    fireEvent.click(screen.getByRole("button", { name: "Registrar corte" }));
    fireEvent.change(screen.getByLabelText("Vendidas"), { target: { value: "11" } });
    expect(screen.getByText(/faltan/i)).toBeTruthy();
    expect((screen.getAllByRole("button", { name: "Registrar corte" }).slice(-1)[0])).toBeDisabled();
    expect(mocks.registerPointCut).not.toHaveBeenCalled();
  });

  it("cobro diferido: importa el neto completo, fecha real y medio", async () => {
    withPointAndStock();
    state.pointOperations = [
      {
        id: "corte_previo", storeId: "store_olivia", pointId: "store_olivia__mostrador", kind: "corte",
        status: "pendiente_de_cobro", effectiveDate: "2026-11-21", confirmedBy: "u1", confirmedAt: NOW,
        totals: { grossSaleCents: 50000, commissionCents: 10000, netCents: 40000, soldCostCents: 25000, pendingCostUnits: 0, writeOffCostCents: 0, writeOffPendingUnits: 0, resultCents: 15000, remainingUnits: 4 },
      },
    ];
    mount();
    fireEvent.click(screen.getByText("Mostrador centro"));
    fireEvent.click(screen.getByRole("tab", { name: "Cortes" }));
    expect(screen.getByText("Cortes del punto")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Registrar cobro" }));
    expect(screen.getAllByText(/\$400/).length).toBeGreaterThan(0); // importe propuesto completo
    fireEvent.change(screen.getByLabelText("Fecha real del cobro"), { target: { value: "2026-12-03" } });
    // El botón del DIÁLOGO es el último «Registrar cobro» visible (el de la
    // lista sigue presente detrás).
    const payButtons = screen.getAllByRole("button", { name: "Registrar cobro" });
    fireEvent.click(payButtons[payButtons.length - 1]);
    await screen.findByText(/Cobro registrado/i);
    expect(mocks.registerPointCutPayment).toHaveBeenCalledWith(
      expect.objectContaining({ corteId: "corte_previo", method: "cash", date: "2026-12-03" })
    );
  });
});

describe("#608 salir de la ficha no descarta en silencio una captura de corte", () => {
  const ISSUE_ENTRY: PointEntry = {
    id: "pe1", storeId: "store_olivia", pointId: "store_olivia__mostrador", productId: "p1",
    productName: "Reloj Citizen", entryDate: "2026-11-01", quantity: 10, consumedQty: 0,
    markedPriceCents: 10000, unitCostCents: 5000, createdAt: NOW, updatedAt: NOW,
  };

  function withStockedPoint() {
    state.points = [
      { id: "store_olivia__mostrador", storeId: "store_olivia", name: "Mostrador centro", active: true, commissionRate: 0.2, createdAt: NOW, updatedAt: NOW },
    ];
    state.pointEntries = [ISSUE_ENTRY];
  }

  function openCapture() {
    fireEvent.click(screen.getByText("Mostrador centro"));
    fireEvent.click(screen.getByRole("button", { name: "Registrar corte" }));
  }

  // From an already-open ficha (the capture toggle reads cutOpen).
  function openCaptureFromFicha() {
    fireEvent.click(screen.getByRole("button", { name: "Registrar corte" }));
  }

  const confirmCutButton = () => screen.getAllByRole("button", { name: "Registrar corte" }).slice(-1)[0];

  it("«Cerrar captura» conserva lo escrito y la fecha: reabrir y reintentar reutiliza la misma intención", async () => {
    withStockedPoint();
    mocks.registerPointCut.mockRejectedValueOnce(new Error("se perdió la respuesta"));
    mount();
    openCapture();
    fireEvent.change(screen.getByLabelText("Vendidas"), { target: { value: "3" } });
    fireEvent.change(screen.getByLabelText("Fecha efectiva"), { target: { value: "2026-11-18" } });
    // Primer envío: la respuesta se pierde y la captura sigue abierta.
    fireEvent.click(confirmCutButton());
    await screen.findByText(/se perdió la respuesta/);
    expect(mocks.registerPointCut).toHaveBeenCalledTimes(1);
    // Cerrar y reabrir NO descarta ni reminte: datos y fecha intactos.
    fireEvent.click(screen.getByRole("button", { name: "Cerrar captura" }));
    fireEvent.click(screen.getByRole("button", { name: "Registrar corte" }));
    expect((screen.getByLabelText("Vendidas") as HTMLInputElement).value).toBe("3");
    expect((screen.getByLabelText("Fecha efectiva") as HTMLInputElement).value).toBe("2026-11-18");
    // El reintento usa la MISMA intención: si el primero sí llegó, el servidor
    // responde ya-registrado en vez de cobrar dos veces el corte.
    fireEvent.click(confirmCutButton());
    await screen.findByText(/Corte registrado/i);
    expect(mocks.registerPointCut).toHaveBeenCalledTimes(2);
    const [first, second] = mocks.registerPointCut.mock.calls.map((call) => call[0].intentId);
    expect(first).toBeTruthy();
    expect(second).toBe(first);
  });

  it("«Volver a puntos» con captura pide confirmación: quedarse conserva todo, confirmar descarta y no traslada la intención", async () => {
    withStockedPoint();
    mocks.registerPointCut.mockRejectedValueOnce(new Error("se perdió la respuesta"));
    mount();
    openCapture();
    fireEvent.change(screen.getByLabelText("Vendidas"), { target: { value: "3" } });
    fireEvent.click(confirmCutButton());
    await screen.findByText(/se perdió la respuesta/);
    const firstIntent = mocks.registerPointCut.mock.calls[0][0].intentId;
    // Salir pide la decisión explícita; quedarse no toca nada.
    fireEvent.click(screen.getByRole("button", { name: "Volver a puntos" }));
    const guard = screen.getByRole("dialog");
    expect(within(guard).getByText(/se pierde/i)).toBeTruthy();
    fireEvent.click(within(guard).getByRole("button", { name: "Seguir capturando" }));
    expect(screen.getByRole("button", { name: "Cerrar captura" })).toBeInTheDocument();
    expect((screen.getByLabelText("Vendidas") as HTMLInputElement).value).toBe("3");
    // Confirmar el descarto sí sale.
    fireEvent.click(screen.getByRole("button", { name: "Volver a puntos" }));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Descartar y salir" }));
    // El listado vuelve (su buscador) y la captura ya no está.
    expect(await screen.findByLabelText("Buscar puntos")).toBeInTheDocument();
    expect(screen.queryByLabelText("Vendidas")).toBeNull();
    // Reabrir el MISMO punto arranca en blanco y con una intención nueva.
    fireEvent.click(screen.getByText("Mostrador centro"));
    fireEvent.click(screen.getByRole("button", { name: "Registrar corte" }));
    expect((screen.getByLabelText("Vendidas") as HTMLInputElement).value).toBe("");
    fireEvent.change(screen.getByLabelText("Vendidas"), { target: { value: "1" } });
    fireEvent.click(confirmCutButton());
    await screen.findByText(/Corte registrado/i);
    expect(mocks.registerPointCut).toHaveBeenCalledTimes(2);
    expect(mocks.registerPointCut.mock.calls[1][0].intentId).not.toBe(firstIntent);
  });

  it("la navegación principal con captura pide confirmación: la ficha no se abandona en silencio", async () => {
    withStockedPoint();
    mount();
    openCapture();
    fireEvent.change(screen.getByLabelText("Vendidas"), { target: { value: "3" } });
    // Un destino cualquiera del panel (p. ej. Inicio) encuentra la compuerta.
    act(() => { navigate("/inicio"); });
    const guard = screen.getByRole("dialog");
    expect(within(guard).getByRole("button", { name: "Seguir capturando" })).toBeInTheDocument();
    // Quedarse conserva la ficha y la captura; no hubo cambio de ruta.
    fireEvent.click(within(guard).getByRole("button", { name: "Seguir capturando" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect((screen.getByLabelText("Vendidas") as HTMLInputElement).value).toBe("3");
    // Confirmar el descarte sí deja salir a la ruta pedida.
    act(() => { navigate("/inicio"); });
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Descartar y salir" }));
    await waitFor(() => expect(screen.queryByLabelText("Vendidas")).toBeNull());
    expect(window.location.pathname).toBe("/inicio");
  });

  it("el retroceso del navegador con captura pide confirmación y conserva la ficha", async () => {
    withStockedPoint();
    mount();
    fireEvent.click(screen.getByText("Mostrador centro"));
    openCaptureFromFicha();
    fireEvent.change(screen.getByLabelText("Vendidas"), { target: { value: "3" } });
    await act(async () => { window.history.back(); });
    const guard = await screen.findByRole("dialog");
    fireEvent.click(within(guard).getByRole("button", { name: "Seguir capturando" }));
    // La ruta restaurada: la captura sigue ahí.
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect((screen.getByLabelText("Vendidas") as HTMLInputElement).value).toBe("3");
    // Confirmar el descarte permite completar el retroceso.
    await act(async () => { window.history.back(); });
    const guard2 = await screen.findByRole("dialog");
    fireEvent.click(within(guard2).getByRole("button", { name: "Descartar y salir" }));
    await waitFor(() => expect(screen.queryByLabelText("Vendidas")).toBeNull());
    expect(await screen.findByLabelText("Buscar puntos")).toBeInTheDocument();
  });

  it("«Volver a puntos» sin datos capturados regresa directo, sin aviso", async () => {
    withStockedPoint();
    mount();
    openCapture();
    fireEvent.click(screen.getByRole("button", { name: "Volver a puntos" }));
    expect(await screen.findByText(/Mostrador centro/)).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("«Cerrar captura» sin datos capturados cierra directo, sin aviso", () => {
    withStockedPoint();
    mount();
    openCapture();
    fireEvent.click(screen.getByRole("button", { name: "Cerrar captura" }));
    expect(screen.getByRole("button", { name: "Registrar corte" })).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

describe("#524 surtir del almacén y retirar en la ficha", () => {
  it("surtir propone el precio del nivel del punto y llama al callable con centavos exactos", async () => {
    state.points = [
      { id: "store_olivia__mostrador", storeId: "store_olivia", name: "Mostrador centro", active: true, priceTierId: "t_retail", commissionRate: 0.2, createdAt: NOW, updatedAt: NOW },
    ];
    state.pointEntries = [];
    mount();
    fireEvent.click(screen.getByText("Mostrador centro"));
    fireEvent.click(screen.getByRole("button", { name: "Surtir del almacén" }));
    // El perfume del almacén (4 disponibles, Regular $950) aparece con su precio sugerido.
    expect(screen.getByText(/4 en almacén/)).toBeTruthy();
    expect((screen.getByLabelText("Precio de etiqueta de Perfume Chanel Chance 100 ml") as HTMLInputElement).value).toBe("950");
    fireEvent.change(screen.getByLabelText("Cantidad de Perfume Chanel Chance 100 ml"), { target: { value: "2" } });
    fireEvent.click(screen.getByRole("button", { name: "Agregar Perfume Chanel Chance 100 ml" }));
    fireEvent.click(screen.getByRole("button", { name: "Surtir piezas" }));
    await screen.findByText(/Surtido: 2 piezas/i);
    expect(mocks.stockPoint).toHaveBeenCalledTimes(1);
    expect(mocks.stockPoint.mock.calls[0][0]).toMatchObject({
      storeId: "store_olivia",
      pointId: "store_olivia__mostrador",
      lines: [{ productId: "p1", qty: 2, markedPriceCents: 95000 }],
    });
    expect(mocks.stockPoint.mock.calls[0][0].physicalDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("#627: mientras surte, el botón anuncia el trabajo y el diálogo no se cierra", async () => {
    state.points = [
      { id: "store_olivia__mostrador", storeId: "store_olivia", name: "Mostrador centro", active: true, priceTierId: "t_retail", commissionRate: 0.2, createdAt: NOW, updatedAt: NOW },
    ];
    state.pointEntries = [];
    let release: (value: { stocked: boolean; units: number }) => void = () => {};
    mocks.stockPoint.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    mount();
    fireEvent.click(screen.getByText("Mostrador centro"));
    fireEvent.click(screen.getByRole("button", { name: "Surtir del almacén" }));
    fireEvent.change(screen.getByLabelText("Cantidad de Perfume Chanel Chance 100 ml"), { target: { value: "2" } });
    fireEvent.click(screen.getByRole("button", { name: "Agregar Perfume Chanel Chance 100 ml" }));
    fireEvent.click(screen.getByRole("button", { name: "Surtir piezas" }));
    // El aviso de trabajo en curso es visible (un arranque en frío puede tardar).
    const trabajando = await screen.findByRole("button", { name: /Surtiendo/i });
    expect(trabajando).toBeDisabled();
    // Ni Cancelar ni Escape abandonan la captura mientras viaja.
    expect(screen.getByRole("button", { name: "Cancelar" })).toBeDisabled();
    fireEvent.keyDown(screen.getByRole("dialog", { name: "Surtir del almacén" }), { key: "Escape" });
    expect(screen.getByRole("dialog", { name: "Surtir del almacén" })).toBeInTheDocument();
    release({ stocked: true, units: 2 });
    await screen.findByText(/Surtido: 2 piezas/i);
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Surtir del almacén" })).toBeNull());
  });

  it("regresión multilínea: una confirmación guarda todas las líneas de búsquedas sucesivas aunque la última siga activa", async () => {
    state.points = [
      { id: "store_olivia__mostrador", storeId: "store_olivia", name: "Mostrador centro", active: true, priceTierId: "t_retail", commissionRate: 0.2, createdAt: NOW, updatedAt: NOW },
    ];
    state.pointEntries = [];
    mocks.stockPoint.mockResolvedValue({ stocked: true, entryCount: 2, units: 3 });
    mount();
    fireEvent.click(screen.getByText("Mostrador centro"));
    fireEvent.click(screen.getByRole("button", { name: "Surtir del almacén" }));
    // Búsqueda 1: el perfume; agrega 2 piezas.
    fireEvent.change(screen.getByLabelText("Buscar"), { target: { value: "Perfume" } });
    fireEvent.change(screen.getByLabelText("Cantidad de Perfume Chanel Chance 100 ml"), { target: { value: "2" } });
    fireEvent.click(screen.getByRole("button", { name: "Agregar Perfume Chanel Chance 100 ml" }));
    // Búsqueda 2: la cartera; agrega 1 pieza. La búsqueda anterior sigue
    // filtrando lo visible, pero la captura ya hecha no se pierde.
    fireEvent.change(screen.getByLabelText("Buscar"), { target: { value: "Cartera" } });
    fireEvent.change(screen.getByLabelText("Cantidad de Cartera de piel · Café"), { target: { value: "1" } });
    fireEvent.click(screen.getByRole("button", { name: "Agregar Cartera de piel · Café" }));
    fireEvent.click(screen.getByRole("button", { name: "Surtir piezas" }));
    await screen.findByText(/Surtido: 3 piezas/i);
    expect(mocks.stockPoint).toHaveBeenCalledTimes(1);
    expect(mocks.stockPoint.mock.calls[0][0].lines).toHaveLength(2);
    expect(mocks.stockPoint.mock.calls[0][0].lines).toEqual(
      expect.arrayContaining([
        { productId: "p1", qty: 2, markedPriceCents: 95000 },
        { productId: "p2", variantId: "v-cafe", qty: 1, markedPriceCents: 95000 },
      ])
    );
  });

  it("retirar agrupa por producto y color del punto y devuelve al almacén", async () => {
    state.points = [
      { id: "store_olivia__mostrador", storeId: "store_olivia", name: "Mostrador centro", active: true, priceTierId: "t_retail", commissionRate: 0.2, createdAt: NOW, updatedAt: NOW },
    ];
    state.pointEntries = [
      { id: "pe1", storeId: "store_olivia", pointId: "store_olivia__mostrador", productId: "p1", productName: "Perfume", entryDate: "2026-11-01", quantity: 2, consumedQty: 0, markedPriceCents: 95000, unitCostCents: 40000, createdAt: NOW, updatedAt: NOW } as PointEntry,
      { id: "pe2", storeId: "store_olivia", pointId: "store_olivia__mostrador", productId: "p2", variantId: "v-cafe", productName: "Cartera", variantColor: "Café", entryDate: "2026-11-01", quantity: 3, consumedQty: 1, markedPriceCents: 68000, unitCostCents: 30000, createdAt: NOW, updatedAt: NOW } as PointEntry,
    ];
    mount();
    fireEvent.click(screen.getByText("Mostrador centro"));
    fireEvent.click(screen.getByRole("button", { name: "Retirar" }));
    // Filas por dimensión con sus existencias en el punto.
    expect(screen.getAllByText(/2 en el punto/).length).toBe(2); // perfume y cartera
    fireEvent.change(screen.getAllByLabelText("Piezas")[1], { target: { value: "1" } });
    fireEvent.click(screen.getByRole("button", { name: "Retirar piezas" }));
    await screen.findByText(/Retiro: 1 piezas/i);
    expect(mocks.withdrawFromPoint).toHaveBeenCalledWith(
      expect.objectContaining({
        storeId: "store_olivia",
        pointId: "store_olivia__mostrador",
        lines: [{ productId: "p2", variantId: "v-cafe", qty: 1 }],
      })
    );
  });
});

describe("#524 anulación de corte en la ficha con mes-abierto", () => {
  const CORTE = {
    id: "corte_latest", storeId: "store_olivia", pointId: "store_olivia__mostrador", kind: "corte" as const,
    status: "pendiente_de_cobro" as const, effectiveDate: "2026-11-21", confirmedBy: "u1", confirmedAt: "2026-11-21T12:00:00.000Z",
    totals: { grossSaleCents: 50000, commissionCents: 10000, netCents: 40000, soldCostCents: 25000, pendingCostUnits: 0, writeOffCostCents: 0, writeOffPendingUnits: 0, resultCents: 15000, remainingUnits: 4 },
  };

  function withCorte() {
    state.points = [
      { id: "store_olivia__mostrador", storeId: "store_olivia", name: "Mostrador centro", active: true, commissionRate: 0.2, createdAt: NOW, updatedAt: NOW },
    ];
    state.pointOperations = [CORTE];
  }

  it("mes abierto: pide motivo, llama al callable y confirma la reposición", async () => {
    withCorte();
    mount();
    fireEvent.click(screen.getByText("Mostrador centro"));
    fireEvent.click(screen.getByRole("tab", { name: "Cortes" }));
    fireEvent.click(screen.getByRole("button", { name: "Anular corte" }));
    expect(screen.getByText(/vuelven exactamente como estaban/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Motivo"), { target: { value: "Se capturó dos veces" } });
    const buttons = screen.getAllByRole("button", { name: "Anular corte" });
    fireEvent.click(buttons[buttons.length - 1]);
    await screen.findByText(/Corte anulado/i);
    expect(mocks.annulPointCut).toHaveBeenCalledWith(
      expect.objectContaining({ corteId: "corte_latest", storeId: "store_olivia", motive: "Se capturó dos veces" })
    );
  });

  it("mes con cierre autorizado: no ofrece anulación ni corrección y dirige a la revisión de ajustes", async () => {
    withCorte();
    mocks.closes = [{ period: "2026-11" }];
    mount();
    fireEvent.click(screen.getByText("Mostrador centro"));
    fireEvent.click(screen.getByRole("tab", { name: "Cortes" }));
    // #583: el registro informa el impedimento en la fila — jamás ofrece una
    // confirmación que el servidor rechazaría.
    await screen.findByText(/cierre autorizado/i);
    expect(screen.queryByRole("button", { name: "Anular corte" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Corregir corte" })).toBeNull();
    expect(screen.getByText(/cierre autorizado/i)).toBeTruthy();
    expect(screen.getByText(/revisi[oó]n de ajustes/i)).toBeTruthy();
    expect(screen.queryByLabelText("Motivo")).toBeNull();
    expect(mocks.annulPointCut).not.toHaveBeenCalled();
  });

  it("#594: el diálogo resume las piezas y el importe que se anulan antes de pedir el motivo", () => {
    state.points = [
      { id: "store_olivia__mostrador", storeId: "store_olivia", name: "Mostrador centro", active: true, commissionRate: 0.2, createdAt: NOW, updatedAt: NOW },
    ];
    state.pointOperations = [{
      ...CORTE, id: "corte_pieces",
      lines: [{ productId: "p2", variantId: "v-cafe", markedPriceCents: 68000, soldQty: 2 }],
      writeOffs: [{ productId: "p2", variantId: "v-cafe", markedPriceCents: 68000, qty: 1, reason: "Dañada en mostrador" }],
      totals: { ...CORTE.totals, netCents: 100000 },
    }];
    mount();
    fireEvent.click(screen.getByText("Mostrador centro"));
    fireEvent.click(screen.getByRole("tab", { name: "Cortes" }));
    fireEvent.click(screen.getByRole("button", { name: "Anular corte" }));
    const dialog = screen.getByRole("dialog", { name: "Anular corte" });
    expect(within(dialog).getByText(/2 vendidas \+ 1 de baja/)).toBeTruthy();
    expect(within(dialog).getByText(/\$1,000\.00/)).toBeTruthy();
    expect(within(dialog).getByText(/Las 3 piezas vuelven exactamente como estaban/)).toBeTruthy();
    expect(within(dialog).getByLabelText("Motivo")).toBeTruthy();
    expect(within(dialog).queryByRole("alert")).toBeNull();
  });

  it("#594: el rechazo de la anulación se lee dentro del diálogo y conserva el motivo", async () => {
    withCorte();
    // The Functions SDK appends the HTTP status to every callable message.
    mocks.annulPointCut.mockRejectedValueOnce(
      Object.assign(new Error("El historial de entradas de este corte no coincide con las piezas registradas. [400]"), { code: "functions/failed-precondition" })
    );
    mount();
    fireEvent.click(screen.getByText("Mostrador centro"));
    fireEvent.click(screen.getByRole("tab", { name: "Cortes" }));
    fireEvent.click(screen.getByRole("button", { name: "Anular corte" }));
    fireEvent.change(screen.getByLabelText("Motivo"), { target: { value: "Se capturó dos veces" } });
    const buttons = screen.getAllByRole("button", { name: "Anular corte" });
    fireEvent.click(buttons[buttons.length - 1]);

    // The floating notice renders under the dialog's veil: the reason lives here.
    const dialog = screen.getByRole("dialog", { name: "Anular corte" });
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "El historial de entradas de este corte no coincide con las piezas registradas."
    );
    expect(within(dialog).getByLabelText("Motivo")).toHaveValue("Se capturó dos veces");
    expect(within(dialog).getByRole("button", { name: "Anular corte" })).toBeEnabled();
    expect(mocks.annulPointCut).toHaveBeenCalledTimes(1);
    // Editing the motive clears the reason.
    fireEvent.change(within(dialog).getByLabelText("Motivo"), { target: { value: "Se capturó tres veces" } });
    expect(within(dialog).queryByRole("alert")).toBeNull();
  });

  it("#620: si Testing actualiza el corte a cobrado mientras el diálogo está abierto, explica el bloqueo y deshabilita Anular", () => {
    withCorte();
    const view = mount();
    fireEvent.click(screen.getByText("Mostrador centro"));
    fireEvent.click(screen.getByRole("tab", { name: "Cortes" }));
    fireEvent.click(screen.getAllByRole("button", { name: "Anular corte" }).slice(-1)[0]);
    fireEvent.change(screen.getByLabelText("Motivo"), { target: { value: "Se capturó dos veces" } });

    state.pointOperations = [
      ...state.pointOperations.map((op) => op.id === "corte_latest" ? { ...op, status: "cobrado" as const } : op),
      { id: "cobro_x", storeId: "store_olivia", pointId: "store_olivia__mostrador", kind: "cobro" as const, corteId: "corte_latest", amountCents: 40000, method: "cash" as const, date: "2026-11-27", confirmedBy: "u1", confirmedAt: "2026-11-27T10:00:00.000Z" } as never,
    ];
    act(() => view.rerender(<ToastProvider><RoutedPoints /></ToastProvider>));

    const dialog = screen.getByRole("dialog", { name: "Anular corte" });
    expect(within(dialog).getByRole("status")).toHaveTextContent(/ya tiene su cobro registrado/i);
    expect(within(dialog).getByLabelText("Motivo")).toHaveValue("Se capturó dos veces");
    expect(within(dialog).getByRole("button", { name: "Anular corte" })).toBeDisabled();
  });

  it("un corte ya cobrado o sin cortes pendientes no ofrece anulación", () => {
    state.points = [
      { id: "store_olivia__mostrador", storeId: "store_olivia", name: "Mostrador centro", active: true, commissionRate: 0.2, createdAt: NOW, updatedAt: NOW },
    ];
    state.pointOperations = [{ ...CORTE, status: "cobrado" as const }];
    mount();
    fireEvent.click(screen.getByText("Mostrador centro"));
    fireEvent.click(screen.getByRole("tab", { name: "Cortes" }));
    expect(screen.queryByRole("button", { name: "Anular corte" })).toBeNull();
  });
});

describe("#524 M1 — el reintento tras respuesta perdida reutiliza la intención", () => {
  const ISSUE_ENTRY: PointEntry = {
    id: "pe1", storeId: "store_olivia", pointId: "store_olivia__mostrador", productId: "p1",
    productName: "Reloj Citizen", entryDate: "2026-11-01", quantity: 10, consumedQty: 0,
    markedPriceCents: 10000, unitCostCents: 5000, createdAt: NOW, updatedAt: NOW,
  };
  function withPoint() {
    state.points = [
      { id: "store_olivia__mostrador", storeId: "store_olivia", name: "Mostrador centro", active: true, commissionRate: 0.2, createdAt: NOW, updatedAt: NOW },
    ];
    state.pointEntries = [ISSUE_ENTRY];
  }

  it("corte: el reintento lleva el MISMO intentId; un corte nuevo lleva otro", async () => {
    withPoint();
    mount();
    fireEvent.click(screen.getByText("Mostrador centro"));
    fireEvent.click(screen.getByRole("button", { name: "Registrar corte" }));
    fireEvent.change(screen.getByLabelText("Vendidas"), { target: { value: "5" } });
    mocks.registerPointCut.mockRejectedValueOnce(new Error("Network request failed"));
    fireEvent.click(screen.getAllByRole("button", { name: "Registrar corte" }).slice(-1)[0]);
    await screen.findByText(/Network request failed/i);
    fireEvent.click(screen.getAllByRole("button", { name: "Registrar corte" }).slice(-1)[0]);
    await screen.findByText(/Corte registrado/i);
    expect(mocks.registerPointCut).toHaveBeenCalledTimes(2);
    const [first, second] = mocks.registerPointCut.mock.calls;
    expect(first[0].intentId).toBeTruthy();
    expect(second[0].intentId).toBe(first[0].intentId);
    // un corte NUEVO (captura reabierta) recibe su propia intención
    fireEvent.click(screen.getByRole("button", { name: "Registrar corte" }));
    fireEvent.change(screen.getByLabelText("Vendidas"), { target: { value: "1" } });
    fireEvent.click(screen.getAllByRole("button", { name: "Registrar corte" }).slice(-1)[0]);
    await screen.findByText(/Corte registrado.*2|Quedan/i);
    const third = mocks.registerPointCut.mock.calls[2];
    expect(third[0].intentId).not.toBe(first[0].intentId);
  });

  it("cobro: el reintento lleva el MISMO intentId", async () => {
    withPoint();
    state.pointOperations = [
      {
        id: "corte_previo", storeId: "store_olivia", pointId: "store_olivia__mostrador", kind: "corte" as const,
        status: "pendiente_de_cobro" as const, effectiveDate: "2026-11-21", confirmedBy: "u1", confirmedAt: NOW,
        totals: { grossSaleCents: 50000, commissionCents: 10000, netCents: 40000, soldCostCents: 25000, pendingCostUnits: 0, writeOffCostCents: 0, writeOffPendingUnits: 0, resultCents: 15000, remainingUnits: 4 },
      },
    ];
    mount();
    fireEvent.click(screen.getByText("Mostrador centro"));
    fireEvent.click(screen.getByRole("tab", { name: "Cortes" }));
    mocks.registerPointCutPayment.mockRejectedValueOnce(new Error("Network request failed"));
    fireEvent.click(screen.getByRole("button", { name: "Registrar cobro" }));
    fireEvent.click(screen.getAllByRole("button", { name: "Registrar cobro" }).slice(-1)[0]);
    await screen.findByText(/Network request failed/i);
    fireEvent.click(screen.getAllByRole("button", { name: "Registrar cobro" }).slice(-1)[0]);
    await screen.findByText(/Cobro registrado/i);
    const [first, second] = mocks.registerPointCutPayment.mock.calls;
    expect(first[0].intentId).toBeTruthy();
    expect(second[0].intentId).toBe(first[0].intentId);
  });

  it("anulación: el reintento lleva el MISMO intentId", async () => {
    withPoint();
    state.pointOperations = [
      {
        id: "corte_previo", storeId: "store_olivia", pointId: "store_olivia__mostrador", kind: "corte" as const,
        status: "pendiente_de_cobro" as const, effectiveDate: "2026-11-21", confirmedBy: "u1", confirmedAt: NOW,
        totals: { grossSaleCents: 50000, commissionCents: 10000, netCents: 40000, soldCostCents: 25000, pendingCostUnits: 0, writeOffCostCents: 0, writeOffPendingUnits: 0, resultCents: 15000, remainingUnits: 4 },
      },
    ];
    mount();
    fireEvent.click(screen.getByText("Mostrador centro"));
    fireEvent.click(screen.getByRole("tab", { name: "Cortes" }));
    fireEvent.click(screen.getByRole("button", { name: "Anular corte" }));
    fireEvent.change(screen.getByLabelText("Motivo"), { target: { value: "Error de captura" } });
    mocks.annulPointCut.mockRejectedValueOnce(new Error("Network request failed"));
    const annulConfirm = screen.getAllByRole("button", { name: "Anular corte" }).slice(-1)[0];
    fireEvent.click(annulConfirm);
    await screen.findByText(/Network request failed/i);
    fireEvent.click(screen.getAllByRole("button", { name: "Anular corte" }).slice(-1)[0]);
    await screen.findByText(/Corte anulado/i);
    const [first, second] = mocks.annulPointCut.mock.calls;
    expect(first[0].intentId).toBeTruthy();
    expect(second[0].intentId).toBe(first[0].intentId);
  });

  it("surtir: el reintento lleva el MISMO intentId y la MISMA carga", async () => {
    state.points = [
      { id: "store_olivia__mostrador", storeId: "store_olivia", name: "Mostrador centro", active: true, priceTierId: "t_retail", commissionRate: 0.2, createdAt: NOW, updatedAt: NOW },
    ];
    state.pointEntries = [];
    mount();
    fireEvent.click(screen.getByText("Mostrador centro"));
    fireEvent.click(screen.getByRole("button", { name: "Surtir del almacén" }));
    fireEvent.change(screen.getByLabelText("Cantidad de Perfume Chanel Chance 100 ml"), { target: { value: "3" } });
    fireEvent.click(screen.getByRole("button", { name: "Agregar Perfume Chanel Chance 100 ml" }));
    mocks.stockPoint.mockRejectedValueOnce(new Error("Network request failed"));
    fireEvent.click(screen.getByRole("button", { name: "Surtir piezas" }));
    await screen.findByText(/Network request failed/i);
    fireEvent.click(screen.getByRole("button", { name: "Surtir piezas" }));
    await screen.findByText(/Surtido:/i);
    const [first, second] = mocks.stockPoint.mock.calls;
    // #524 revisión: la intención debe EXISTIR — "" === "" sería una prueba vacía
    // (así se detectó el botón de surtido que no acuñaba).
    expect(first[0].intentId).toBeTruthy();
    expect(second[0].intentId).toBe(first[0].intentId);
    // #569: la carga del reintento es idéntica — una edición tras respuesta
    // perdida nunca se envía como confirmación nueva.
    expect(second[0].lines).toEqual(first[0].lines);
    expect(second[0].physicalDate).toBe(first[0].physicalDate);
  });

  it("retirar: el reintento lleva el MISMO intentId", async () => {
    state.points = [
      { id: "store_olivia__mostrador", storeId: "store_olivia", name: "Mostrador centro", active: true, commissionRate: 0.2, createdAt: NOW, updatedAt: NOW },
    ];
    state.pointEntries = [
      { id: "pe1", storeId: "store_olivia", pointId: "store_olivia__mostrador", productId: "p1", productName: "Perfume", entryDate: "2026-11-01", quantity: 4, consumedQty: 0, markedPriceCents: 95000, unitCostCents: 40000, createdAt: NOW, updatedAt: NOW } as PointEntry,
    ];
    mount();
    fireEvent.click(screen.getByText("Mostrador centro"));
    fireEvent.click(screen.getByRole("button", { name: "Retirar" }));
    fireEvent.change(screen.getAllByLabelText("Piezas")[0], { target: { value: "2" } });
    mocks.withdrawFromPoint.mockRejectedValueOnce(new Error("Network request failed"));
    fireEvent.click(screen.getByRole("button", { name: "Retirar piezas" }));
    await screen.findByText(/Network request failed/i);
    fireEvent.click(screen.getByRole("button", { name: "Retirar piezas" }));
    await screen.findByText(/Retiro:/i);
    const [first, second] = mocks.withdrawFromPoint.mock.calls;
    expect(first[0].intentId).toBeTruthy();
    expect(second[0].intentId).toBe(first[0].intentId);
  });
});

describe("#524 Exhibidores: pestaña, entrega, costo y retiro", () => {
  const POINT_ID = "store_olivia__mostrador";

  function withPoint() {
    state.points = [
      { id: POINT_ID, storeId: "store_olivia", name: "Mostrador centro", active: true, priceTierId: "t_retail", commissionRate: 0.2, createdAt: NOW, updatedAt: NOW },
    ];
  }

  function exhibitor(over: Partial<import("../../types").PointExhibitor> = {}): import("../../types").PointExhibitor {
    return {
      id: "pex_d1_0",
      storeId: "store_olivia",
      pointId: POINT_ID,
      deliveryId: "d1",
      lineIndex: 0,
      name: "Tabla",
      deliveredAt: "2026-11-01",
      opening: true,
      unitCostCents: 10400,
      deliveredBy: "u1",
      createdAt: NOW,
      ...over,
    };
  }

  /** La misión del PO: apertura 2×$104 + $58 + $72 = $338; +$90 posterior. */
  function missionPieces(): Array<import("../../types").PointExhibitor> {
    return [
      exhibitor({ id: "pex_d1_0" }),
      exhibitor({ id: "pex_d1_1" }),
      exhibitor({ id: "pex_d1_2", lineIndex: 1, name: "Exhibidor chico", unitCostCents: 5800 }),
      exhibitor({ id: "pex_d1_3", lineIndex: 2, name: "Exhibidor grande", unitCostCents: 7200 }),
      exhibitor({ id: "pex_d2_0", deliveryId: "d2", lineIndex: 0, name: "Exhibidor mediano", deliveredAt: "2026-11-15", opening: false, unitCostCents: 9000 }),
    ];
  }

  function openExhibidoresTab() {
    mount();
    fireEvent.click(screen.getByText("Mostrador centro"));
    fireEvent.click(screen.getByRole("tab", { name: "Exhibidores" }));
  }

  it("la pestaña arranca vacía y ofrece registrar la primera entrega", () => {
    withPoint();
    openExhibidoresTab();
    expect(screen.getByText("Este punto todavía no tiene exhibidores")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Registrar entrega" })).toBeTruthy();
    // La pestaña Mercancía sigue disponible y es la predeterminada.
    expect(screen.getByRole("tab", { name: "Inventario" })).toBeTruthy();
  });

  it("misión viva: apertura $338 y asignado $338; retirar una tabla deja 338/324", () => {
    withPoint();
    state.pointExhibitors = missionPieces();
    openExhibidoresTab();
    expect(screen.getByText(/Costo de apertura/).textContent).toContain("338");
    expect(screen.getByText(/Costo de exhibidores asignados/).textContent).toContain("428");
    // Retiro de una tabla: la pieza más antigua sale; la apertura no se reduce.
    cleanup();
    state.pointExhibitors = missionPieces().map((piece, index) =>
      index === 0 ? { ...piece, withdrawnAt: "2026-11-20", withdrawnBy: "u2", withdrawalIntentionId: "w1" } : piece
    );
    openExhibidoresTab();
    expect(screen.getByText(/Costo de apertura/).textContent).toContain("338");
    expect(screen.getByText(/Costo de exhibidores asignados/).textContent).toContain("324");
    expect(screen.getByText(/entregado 1 nov/).textContent).toContain("retirado 20 nov");
  });

  it("entrega con renglones y apertura: llamada exacta al callable", async () => {
    withPoint();
    openExhibidoresTab();
    fireEvent.click(screen.getByRole("button", { name: "Registrar entrega" }));
    fireEvent.change(screen.getAllByLabelText("Exhibidor")[0], { target: { value: "Tabla" } });
    fireEvent.change(screen.getAllByLabelText("Piezas")[0], { target: { value: "2" } });
    fireEvent.change(screen.getAllByLabelText("Costo por pieza")[0], { target: { value: "104" } });
    fireEvent.click(screen.getByRole("button", { name: "+ Agregar exhibidor" }));
    fireEvent.change(screen.getAllByLabelText("Exhibidor")[1], { target: { value: "Exhibidor chico" } });
    fireEvent.change(screen.getAllByLabelText("Piezas")[1], { target: { value: "1" } });
    fireEvent.change(screen.getAllByLabelText("Costo por pieza")[1], { target: { value: "58" } });
    fireEvent.click(screen.getByLabelText(/Entrega de apertura/));
    fireEvent.click(screen.getByRole("button", { name: "Entregar" }));
    await screen.findByText(/Entrega registrada: \d+ exhibidores de apertura\./i);
    expect(mocks.deliverPointExhibitors).toHaveBeenCalledTimes(1);
    expect(mocks.deliverPointExhibitors.mock.calls[0][0]).toMatchObject({
      storeId: "store_olivia",
      pointId: POINT_ID,
      opening: true,
      lines: [
        { name: "Tabla", quantity: 2, unitCostCents: 10400 },
        { name: "Exhibidor chico", quantity: 1, unitCostCents: 5800 },
      ],
    });
    expect(mocks.deliverPointExhibitors.mock.calls[0][0].physicalDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(mocks.deliverPointExhibitors.mock.calls[0][0].intentId).toBeTruthy();
  });

  it("costo pendiente: el total lo nombra y la confirmación va por pieza", async () => {
    withPoint();
    state.pointExhibitors = [
      ...missionPieces(),
      exhibitor({ id: "pex_d3_0", deliveryId: "d3", lineIndex: 0, name: "Barral", deliveredAt: "2026-11-18", opening: false, unitCostCents: undefined }),
    ];
    openExhibidoresTab();
    expect(screen.getByText(/Costo de exhibidores asignados/).textContent).toContain("428");
    expect(screen.getByText(/1 sin valorar/)).toBeTruthy();
    expect(screen.getByText(/1 con costo pendiente/)).toBeTruthy();
    fireEvent.click(screen.getAllByRole("button", { name: "Confirmar costo" })[0]);
    fireEvent.change(screen.getByLabelText("Costo por pieza"), { target: { value: "58" } });
    fireEvent.click(screen.getAllByRole("button", { name: "Confirmar costo" }).slice(-1)[0]);
    await screen.findByText(/Costo confirmado/i);
    expect(mocks.confirmExhibitorCost).toHaveBeenCalledTimes(1);
    expect(mocks.confirmExhibitorCost.mock.calls[0][0]).toMatchObject({
      storeId: "store_olivia",
      pointId: POINT_ID,
      items: [{ exhibitorId: "pex_d3_0", unitCostCents: 5800 }],
    });
  });

  it("retirar exhibidores: la línea lleva entrega y renglón exactos", async () => {
    withPoint();
    state.pointExhibitors = missionPieces();
    openExhibidoresTab();
    fireEvent.click(screen.getByRole("button", { name: "Retirar exhibidores" }));
    const tablaRow = screen.getAllByLabelText("Piezas")[0];
    fireEvent.change(tablaRow, { target: { value: "1" } });
    fireEvent.click(screen.getByRole("button", { name: "Retirar" }));
    await screen.findByText(/Retiro registrado: 1 exhibidor/i);
    expect(mocks.withdrawPointExhibitors).toHaveBeenCalledTimes(1);
    expect(mocks.withdrawPointExhibitors.mock.calls[0][0]).toMatchObject({
      storeId: "store_olivia",
      pointId: POINT_ID,
      lines: [{ deliveryId: "d1", lineIndex: 0, quantity: 1 }],
    });
    expect(mocks.withdrawPointExhibitors.mock.calls[0][0].intentId).toBeTruthy();
  });

  it("entrega: el reintento lleva el MISMO intentId no vacío", async () => {
    withPoint();
    openExhibidoresTab();
    fireEvent.click(screen.getByRole("button", { name: "Registrar entrega" }));
    fireEvent.change(screen.getAllByLabelText("Exhibidor")[0], { target: { value: "Tabla" } });
    fireEvent.change(screen.getAllByLabelText("Piezas")[0], { target: { value: "2" } });
    mocks.deliverPointExhibitors.mockRejectedValueOnce(new Error("Network request failed"));
    fireEvent.click(screen.getByRole("button", { name: "Entregar" }));
    await screen.findByText(/Network request failed/i);
    fireEvent.click(screen.getByRole("button", { name: "Entregar" }));
    await screen.findByText(/Entrega registrada/i);
    const [first, second] = mocks.deliverPointExhibitors.mock.calls;
    expect(first[0].intentId).toBeTruthy();
    expect(second[0].intentId).toBe(first[0].intentId);
  });

  it("los exhibidores no tocan las cifras de mercancía de la ficha", () => {
    withPoint();
    state.pointExhibitors = missionPieces();
    state.pointEntries = [
      { id: "pe1", storeId: "store_olivia", pointId: POINT_ID, productId: "p1", productName: "Perfume", entryDate: "2026-11-01", quantity: 5, consumedQty: 0, markedPriceCents: 10000, unitCostCents: 5000, createdAt: NOW, updatedAt: NOW } as PointEntry,
    ];
    openExhibidoresTab();
    fireEvent.click(screen.getByRole("tab", { name: "Inventario" }));
    // Valor al costo sigue siendo el de las ENTRADAS de mercancía (5 × $50).
    expect(screen.getByText(/Valor al costo/).textContent).toContain("250");
    expect(screen.getByText(/Valor al precio marcado/).textContent).toContain("500");
  });
});

describe("#569 surtido directo con variantes y captura en lote", () => {
  const ANILLO = "Anillo Ajustable Nombre Largo Brillante";

  /** El ejemplo de la issue: dos variantes con precio propio, una agotada,
   * un producto sin variantes y un diseño con precio compartido/ausente. */
  function surtidoProducts(): Product[] {
    const variant = (id: string, color: string, quantityOnHand: number, cost: number | undefined, prices?: Record<string, number>) =>
      ({ id, color, quantityOnHand, ...(cost !== undefined ? { cost } : {}), ...(prices ? { prices } : {}), createdAt: NOW, updatedAt: NOW });
    return [
      {
        id: "p-anillo",
        storeId: "store_olivia",
        name: ANILLO,
        category: "jewelry",
        isPublic: true,
        quantityOnHand: undefined,
        variants: [
          variant("v-dorado", "Dorado", 8, 65, { t_retail: 160 }),
          variant("v-plateado", "Plateado", 8, 68, { t_retail: 165 }),
          variant("v-rosa", "Rosa", 0, 70, { t_retail: 170 }),
        ],
      },
      {
        id: "p-reloj",
        storeId: "store_olivia",
        name: "Reloj B",
        category: "jewelry",
        isPublic: true,
        quantityOnHand: 12,
        cost: 45,
        prices: { t_retail: 120 },
      },
      {
        id: "p-arete",
        storeId: "store_olivia",
        name: "Arete C",
        category: "jewelry",
        isPublic: true,
        quantityOnHand: undefined,
        prices: { t_retail: 100 },
        variants: [
          variant("v-oro", "Oro", 5, undefined), // comparte el precio del diseño
          variant("v-perla", "Perla", 5, 40, { t_girly: 90 }), // mapa propio SIN el nivel del punto
        ],
      },
    ] as Product[];
  }

  function withEmptyPoint(products: Product[] = surtidoProducts()) {
    state.points = [
      { id: "store_olivia__mostrador", storeId: "store_olivia", name: "Mostrador centro", active: true, priceTierId: "t_retail", commissionRate: 0.2, createdAt: NOW, updatedAt: NOW },
    ];
    state.pointEntries = [];
    state.orders = [];
    state.products = products;
  }

  function openDialog() {
    mount();
    fireEvent.click(screen.getByText("Mostrador centro"));
    fireEvent.click(screen.getByRole("button", { name: "Surtir del almacén" }));
  }

  it("ficha vacía: «Surtir del almacén» es la acción principal y abre sin pedidos; la conversión queda como alternativa", () => {
    withEmptyPoint();
    mount();
    fireEvent.click(screen.getByText("Mostrador centro"));
    const surtir = screen.getByRole("button", { name: "Surtir del almacén" });
    expect(surtir).toBeEnabled();
    expect(screen.getByRole("button", { name: "Usar como surtido inicial" })).toBeTruthy();
    fireEvent.click(surtir);
    // El diálogo abre sobre el almacén disponible, sin pedir un pedido.
    expect(screen.getByText("Dorado")).toBeTruthy();
    expect(screen.getByRole("button", { name: `Agregar ${ANILLO} · Dorado` })).toBeEnabled();
  });

  it("buscar «Dorado» muestra el diseño una vez con sus hermanas; la variante agotada queda visible sin captura", () => {
    withEmptyPoint();
    openDialog();
    fireEvent.change(screen.getByLabelText("Buscar"), { target: { value: "Dorado" } });
    expect(screen.getAllByText(ANILLO).length).toBe(1);
    expect(screen.getByText("Dorado")).toBeTruthy();
    expect(screen.getByText("Plateado")).toBeTruthy(); // la hermana llega con la coincidencia
    expect(screen.getByText("Rosa")).toBeTruthy(); // la agotada no se esconde tras la búsqueda
    expect(screen.getByText(/Sin existencias/)).toBeTruthy();
    expect(screen.getByRole("button", { name: `Agregar ${ANILLO} · Rosa` })).toBeDisabled();
    expect(screen.queryByText("Reloj B")).toBeNull(); // los demás diseños no
  });

  it("misión del ejemplo: dos variantes con precios propios + producto sin variantes en UNA confirmación exacta", async () => {
    withEmptyPoint();
    mocks.stockPoint.mockResolvedValue({ stocked: true, entryCount: 3, units: 5 });
    openDialog();
    // La vista inicial prioriza lo disponible: Rosa (agotada) no aparece.
    expect(screen.queryByText("Rosa")).toBeNull();
    fireEvent.change(screen.getByLabelText(`Cantidad de ${ANILLO} · Dorado`), { target: { value: "2" } });
    fireEvent.change(screen.getByLabelText(`Precio de etiqueta de ${ANILLO} · Dorado`), { target: { value: "169.50" } });
    fireEvent.click(screen.getByRole("button", { name: `Agregar ${ANILLO} · Dorado` }));
    // Plateado conserva su sugerido propio (165), no el de su hermana.
    fireEvent.change(screen.getByLabelText(`Cantidad de ${ANILLO} · Plateado`), { target: { value: "1" } });
    fireEvent.click(screen.getByRole("button", { name: `Agregar ${ANILLO} · Plateado` }));
    // Una búsqueda nueva no quita ni confirma lo ya capturado.
    fireEvent.change(screen.getByLabelText("Buscar"), { target: { value: "Reloj B" } });
    fireEvent.change(screen.getByLabelText("Cantidad de Reloj B"), { target: { value: "2" } });
    fireEvent.click(screen.getByRole("button", { name: "Agregar Reloj B" }));
    // El foco cae en el renglón recién agregado, no se pierde.
    expect(document.activeElement).toBe(screen.getByLabelText("Cantidad a surtir de Reloj B"));
    expect(screen.getByText("Piezas para surtir")).toBeTruthy();
    expect(screen.getByText(/5 piezas en 3 renglones/)).toBeTruthy();
    expect(screen.getByText(/destino Mostrador centro/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Surtir piezas" }));
    await screen.findByText(/Surtido: 5 piezas/i);
    expect(mocks.stockPoint).toHaveBeenCalledTimes(1);
    expect(mocks.stockPoint.mock.calls[0][0].lines).toEqual([
      { productId: "p-anillo", variantId: "v-dorado", qty: 2, markedPriceCents: 16950 },
      { productId: "p-anillo", variantId: "v-plateado", qty: 1, markedPriceCents: 16500 },
      { productId: "p-reloj", qty: 2, markedPriceCents: 12000 },
    ]);
    expect(mocks.stockPoint.mock.calls[0][0].intentId).toBeTruthy();
    expect(mocks.stockPoint.mock.calls[0][0].pointId).toBe("store_olivia__mostrador");
    // #574: la ficha sigue abierta tras el surtido (la vista propia reemplaza
    // al listado, así que el nombre aparece una vez: el título de la ficha).
    expect(screen.getByText("Mostrador centro")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Volver a puntos" })).toBeInTheDocument();
  });

  it("un renglón agregado queda «Agregado» (sin duplicar) y «Quitar» lo libera", () => {
    withEmptyPoint();
    openDialog();
    fireEvent.change(screen.getByLabelText(`Cantidad de ${ANILLO} · Dorado`), { target: { value: "1" } });
    fireEvent.click(screen.getByRole("button", { name: `Agregar ${ANILLO} · Dorado` }));
    expect(screen.getByRole("button", { name: "Agregado" })).toBeDisabled();
    expect(screen.getByText(/1 pieza en 1 renglón/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: `Quitar ${ANILLO} · Dorado` }));
    expect(screen.queryByRole("button", { name: "Agregado" })).toBeNull();
    expect(screen.getByRole("button", { name: `Agregar ${ANILLO} · Dorado` })).toBeEnabled();
    // Sin renglones, el bloque de captura no ocupa espacio.
    expect(screen.queryByText("Piezas para surtir")).toBeNull();
  });

  it("precios: la variante que comparte el del diseño lo trae sugerido; la de mapa propio sin el nivel lo pide", () => {
    withEmptyPoint();
    openDialog();
    // Renglones disponibles: Dorado, Plateado, Reloj B, Oro (comparte el del
    // diseño) y Perla (mapa propio SIN el nivel del punto).
    const priceOf = (name: string) =>
      (screen.getByLabelText(`Precio de etiqueta de ${name}`) as HTMLInputElement).value;
    expect(priceOf(`${ANILLO} · Dorado`)).toBe("160");
    expect(priceOf(`${ANILLO} · Plateado`)).toBe("165");
    expect(priceOf("Reloj B")).toBe("120");
    expect(priceOf("Arete C · Oro")).toBe("100");
    expect(priceOf("Arete C · Perla")).toBe("");
    expect(screen.getAllByText(/Sin precio sugerido en este nivel/).length).toBe(1);
    // Sin precio válido no se agrega: el renglón explica qué falta.
    fireEvent.change(screen.getByLabelText("Cantidad de Arete C · Perla"), { target: { value: "1" } });
    fireEvent.click(screen.getByRole("button", { name: "Agregar Arete C · Perla" }));
    expect(screen.getByText("Captura el precio de etiqueta.")).toBeTruthy();
    expect(screen.queryByText(/renglones/)).toBeNull();
  });

  it("un renglón inválido detiene el lote completo: el callable recibe cero llamadas hasta corregir", async () => {
    withEmptyPoint();
    mocks.stockPoint.mockResolvedValue({ stocked: true, entryCount: 2, units: 3 });
    openDialog();
    fireEvent.change(screen.getByLabelText(`Cantidad de ${ANILLO} · Dorado`), { target: { value: "2" } });
    fireEvent.click(screen.getByRole("button", { name: `Agregar ${ANILLO} · Dorado` }));
    fireEvent.change(screen.getByLabelText(`Cantidad de ${ANILLO} · Plateado`), { target: { value: "1" } });
    fireEvent.click(screen.getByRole("button", { name: `Agregar ${ANILLO} · Plateado` }));
    // Edita la captura: más piezas que la existencia del almacén.
    fireEvent.change(screen.getByLabelText(`Cantidad a surtir de ${ANILLO} · Plateado`), { target: { value: "99" } });
    fireEvent.click(screen.getByRole("button", { name: "Surtir piezas" }));
    expect(await screen.findByText("Sólo hay 8 en almacén.")).toBeTruthy();
    expect(mocks.stockPoint).not.toHaveBeenCalled();
    // Precio vacío: el mismo freno para todo el lote.
    fireEvent.change(screen.getByLabelText(`Precio de etiqueta a surtir de ${ANILLO} · Dorado`), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Surtir piezas" }));
    expect(await screen.findByText("Captura el precio de etiqueta.")).toBeTruthy();
    expect(mocks.stockPoint).not.toHaveBeenCalled();
    // Corrige y la confirmación sale completa.
    fireEvent.change(screen.getByLabelText(`Cantidad a surtir de ${ANILLO} · Plateado`), { target: { value: "1" } });
    fireEvent.change(screen.getByLabelText(`Precio de etiqueta a surtir de ${ANILLO} · Dorado`), { target: { value: "169.50" } });
    fireEvent.click(screen.getByRole("button", { name: "Surtir piezas" }));
    await screen.findByText(/Surtido: 3 piezas/i);
    expect(mocks.stockPoint).toHaveBeenCalledTimes(1);
    expect(mocks.stockPoint.mock.calls[0][0].lines).toHaveLength(2);
  });

  it("cancelar descarta la captura: al reabrir no aparece nada de otra sesión", () => {
    withEmptyPoint();
    openDialog();
    fireEvent.change(screen.getByLabelText(`Cantidad de ${ANILLO} · Dorado`), { target: { value: "1" } });
    fireEvent.click(screen.getByRole("button", { name: `Agregar ${ANILLO} · Dorado` }));
    fireEvent.click(screen.getByRole("button", { name: "Cancelar" }));
    expect(screen.queryByText("Piezas para surtir")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Surtir del almacén" }));
    expect(screen.queryByText(/renglones/)).toBeNull();
    expect(mocks.stockPoint).not.toHaveBeenCalled();
  });
});

// #583 — corregir el último corte de un punto sin perder la captura: la
// ficha identifica el corte concreto (fecha, estado, importe) y ofrece la
// corrección DESDE el registro, con la captura original recuperada, el
// efecto visible en piezas e importe, motivo y confirmación única.
describe("#583 corregir el corte desde su registro en la ficha", () => {
  const POINT = { id: "store_olivia__mostrador", storeId: "store_olivia", name: "Mostrador centro", active: true, commissionRate: 0.2, createdAt: NOW, updatedAt: NOW };
  const CORTE_3P = {
    id: "corte_3p",
    storeId: "store_olivia",
    pointId: "store_olivia__mostrador",
    kind: "corte" as const,
    status: "pendiente_de_cobro" as const,
    effectiveDate: "2026-11-26",
    commissionRate: 0.2,
    confirmedBy: "u1",
    confirmedAt: "2026-11-26T12:00:00.000Z",
    lines: [{ productId: "p2", variantId: "v-cafe", markedPriceCents: 68000, soldQty: 3 }],
    writeOffs: [],
    saleAllocations: [{ lineIndex: 0, allocations: [{ entryId: "pe-cafe", quantity: 3 }] }],
    writeOffAllocations: [],
    totals: { grossSaleCents: 204000, commissionCents: 40800, netCents: 163200, soldCostCents: 90000, pendingCostUnits: 0, writeOffCostCents: 0, writeOffPendingUnits: 0, resultCents: 73200, remainingUnits: 8 },
  };

  function withCorteOf3() {
    state.points = [POINT];
    state.pointEntries = [
      { id: "pe-cafe", storeId: "store_olivia", pointId: POINT.id, productId: "p2", variantId: "v-cafe", productName: "Cartera de piel", variantColor: "Café", entryDate: "2026-11-20", quantity: 10, consumedQty: 3, markedPriceCents: 68000, unitCostCents: 30000, createdAt: NOW, updatedAt: NOW } as PointEntry,
      { id: "pe-negra", storeId: "store_olivia", pointId: POINT.id, productId: "p2", variantId: "v-negra", productName: "Cartera de piel", variantColor: "Negra", entryDate: "2026-11-20", quantity: 4, consumedQty: 0, markedPriceCents: 68000, unitCostCents: 30000, createdAt: NOW, updatedAt: NOW } as PointEntry,
    ];
    state.pointOperations = [CORTE_3P];
  }

  it("#620 M1: si el corte se cobra en paralelo, el diálogo abierto explica por qué se bloqueó", async () => {
    withCorteOf3();
    const view = mount();
    fireEvent.click(screen.getByText("Mostrador centro"));
    fireEvent.click(screen.getByRole("tab", { name: "Cortes" }));
    fireEvent.click(screen.getAllByRole("button", { name: "Corregir corte" }).slice(-1)[0]);
    // Mientras revisa la corrección, otra sesión cobra el corte.
    state.pointOperations = [
      ...state.pointOperations.map((op) => op.id === "corte_3p" ? { ...op, status: "cobrado" as const } : op),
      { id: "cobro_x", storeId: "store_olivia", pointId: POINT.id, kind: "cobro" as const, corteId: "corte_3p", amountCents: 163200, method: "cash" as const, date: "2026-11-27", confirmedBy: "u1", confirmedAt: "2026-11-27T10:00:00.000Z" } as never,
    ];
    view.rerender(
      <ToastProvider>
        <RoutedPoints />
      </ToastProvider>
    );
    const dialogo = screen.getByRole("dialog", { name: "Corregir corte" });
    expect(await within(dialogo).findByText(/ya tiene su cobro registrado/i)).toBeInTheDocument();
    expect(within(dialogo).getByRole("button", { name: "Corregir corte" })).toBeDisabled();
  });

  it("#620 M2: una captura inválida no pinta resumen vacío; a cero piezas se explica que el camino es Anular", () => {
    withCorteOf3();
    // Un movimiento posterior vuelve esta corrección de sólo reducción.
    state.pointOperations.push({
      ...CORTE_3P, id: "corte_post", confirmedAt: "2026-11-26T13:00:00.000Z",
      lines: [{ productId: "p2", variantId: "v-negra", markedPriceCents: 68000, soldQty: 1 }],
    } as never);
    mount();
    fireEvent.click(screen.getByText("Mostrador centro"));
    fireEvent.click(screen.getByRole("tab", { name: "Cortes" }));
    fireEvent.click(screen.getAllByRole("button", { name: "Corregir corte (sólo reducir)" }).slice(-1)[0]);
    // Aumento inválido (3 → 5): el aviso se lee y no hay resumen engañoso.
    fireEvent.change(screen.getAllByLabelText("Vendidas")[0], { target: { value: "5" } });
    expect(screen.getByRole("alert").textContent).toMatch(/respeta las cantidades del corte original/);
    expect(screen.queryByText(/Corregido: 0 piezas/)).toBeNull();
    // Cero piezas: el botón espera y se explica el camino correcto.
    fireEvent.change(screen.getAllByLabelText("Vendidas")[0], { target: { value: "0" } });
    expect(screen.getByText(/usa «Anular corte»/i)).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Corregir corte" }).slice(-1)[0]).toBeDisabled();
  });

  it("#620 M2: un aumento que excede la disponibilidad no sugiere anular el corte", () => {
    withCorteOf3();
    mount();
    fireEvent.click(screen.getByText("Mostrador centro"));
    fireEvent.click(screen.getByRole("tab", { name: "Cortes" }));
    fireEvent.click(screen.getAllByRole("button", { name: "Corregir corte" }).slice(-1)[0]);
    fireEvent.change(screen.getAllByLabelText("Vendidas")[0], { target: { value: "11" } });

    expect(screen.queryByText(/Corregido: 0 piezas/)).toBeNull();
    expect(screen.queryByText(/usa «Anular corte»/i)).toBeNull();
  });

  it("la ficha lista el corte concreto con fecha, estado e importe y ofrece corregirlo desde el registro", () => {
    withCorteOf3();
    mount();
    fireEvent.click(screen.getByText("Mostrador centro"));
    fireEvent.click(screen.getByRole("tab", { name: "Cortes" }));
    expect(screen.getByText("Cortes del punto")).toBeTruthy();
    expect(screen.getByText(/26 nov.*2026/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Corregir corte" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Anular corte" })).toBeTruthy();
  });

  it("#620 (UX): la fila del corte anuncia sus piezas con variante y el camino de corrección cuando ya está cobrado", () => {
    withCorteOf3();
    const view = mount();
    fireEvent.click(screen.getByText("Mostrador centro"));
    fireEvent.click(screen.getByRole("tab", { name: "Cortes" }));
    // M3: producto y variante leídos en la fila, no sólo el importe.
    expect(screen.getByText(/3 Café · Cartera de piel/)).toBeTruthy();
    view.unmount();
    // Ventas cobradas: el bloqueo dice cómo corregirse.
    state.pointOperations = [
      { ...CORTE_3P, status: "cobrado" as const },
      { id: "cobro_x", storeId: "store_olivia", pointId: POINT.id, kind: "cobro" as const, corteId: "corte_3p", amountCents: 163200, method: "cash" as const, date: "2026-11-27", confirmedBy: "u1", confirmedAt: "2026-11-27T10:00:00.000Z" } as never,
    ];
    const cobrado = mount();
    fireEvent.click(screen.getByText("Mostrador centro"));
    fireEvent.click(screen.getByRole("tab", { name: "Cortes" }));
    expect(screen.getByText(/El corte ya tiene su cobro registrado\./)).toBeTruthy();
    expect(screen.getByText(/Para corregirlo, pide el ajuste desde el cierre de su mes\./)).toBeTruthy();
    cobrado.unmount();
  });

  it("#620 (UX): la fila anuncia «sólo reducir» cuando hay movimientos posteriores y el corte corregido conserva su lugar por fecha", () => {
    withCorteOf3();
    state.pointOperations = [
      CORTE_3P,
      // Movimiento posterior (retiro) al corte → la corrección es de sólo reducción.
      { id: "reti_post", storeId: "store_olivia", pointId: POINT.id, kind: "retiro" as const, lines: [], entryAllocations: [], units: 1, confirmedBy: "u1", confirmedAt: "2026-11-26T13:00:00.000Z" } as never,
      // Un corte confirmado DESPUÉS pero con fecha efectiva ANTERIOR queda después en la lista por fecha.
      { ...CORTE_3P, id: "corte_temprano", effectiveDate: "2026-11-20", confirmedAt: "2026-11-27T09:00:00.000Z", lines: [{ productId: "p2", variantId: "v-negra", markedPriceCents: 68000, soldQty: 1 }] },
    ];
    mount();
    fireEvent.click(screen.getByText("Mostrador centro"));
    fireEvent.click(screen.getByRole("tab", { name: "Cortes" }));
    // La fila lo anuncia antes de abrir el diálogo.
    expect(screen.getByRole("button", { name: "Corregir corte (sólo reducir)" })).toBeTruthy();
    // Orden por fecha efectiva: 20 nov (temprano) antes que 26 nov (el corregido).
    const fechas = screen.getAllByText(/2[06] nov.*2026/).map((node) => node.textContent ?? "");
    expect(fechas[0]).toMatch(/20 nov/);
    expect(fechas[1]).toMatch(/26 nov/);
  });

  it("recupera la captura original: cantidad por variante, disponibilidad restaurada y resumen original", () => {
    withCorteOf3();
    mount();
    fireEvent.click(screen.getByText("Mostrador centro"));
    fireEvent.click(screen.getByRole("tab", { name: "Cortes" }));
    fireEvent.click(screen.getByRole("button", { name: "Corregir corte" }));
    // La fila de Café vuelve a ver las 10 piezas (7 actuales + 3 del corte).
    expect(screen.getByText(/10 disponibles/)).toBeTruthy();
    expect(screen.getByText(/4 disponibles/)).toBeTruthy();
    const vendidas = screen.getAllByLabelText("Vendidas");
    expect((vendidas[0] as HTMLInputElement).value).toBe("3");
    expect((vendidas[1] as HTMLInputElement).value).toBe("");
    expect(screen.getByText(/Original: 3 piezas/)).toBeTruthy();
    // #620 M3: la variante se lee COMPLETA en la línea (nombre + color), sin truncar.
    const dialogo = screen.getByRole("dialog", { name: "Corregir corte" });
    expect(within(dialogo).getAllByText("Cartera de piel").length).toBe(2); // Café y Negra
    expect(within(dialogo).getAllByText("Café").length).toBeGreaterThan(0);
    // Al abrir, original y corregido coinciden: el efecto se revisa al editar.
    expect(screen.getAllByText(/neto \$1,632/).length).toBe(2);
    // Sin motivo no hay confirmación posible.
    const confirm = screen.getAllByRole("button", { name: "Corregir corte" }).slice(-1)[0];
    expect(confirm).toBeDisabled();
  });

  it("corregir 3 → 2: revisa el efecto (piezas e importe) y envía las líneas exactas con fecha y comisión del original", async () => {
    withCorteOf3();
    mount();
    fireEvent.click(screen.getByText("Mostrador centro"));
    fireEvent.click(screen.getByRole("tab", { name: "Cortes" }));
    fireEvent.click(screen.getByRole("button", { name: "Corregir corte" }));
    fireEvent.change(screen.getAllByLabelText("Vendidas")[0], { target: { value: "2" } });
    // Efecto visible antes de confirmar: neto nuevo vs original.
    expect(screen.getByText(/Corregido: 2 piezas/)).toBeTruthy();
    expect(screen.getByText(/neto \$1,088/)).toBeTruthy();
    expect(screen.getByText(/Quedan 12 piezas/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Motivo de la corrección"), { target: { value: "Eran 2, no 3" } });
    fireEvent.click(screen.getAllByRole("button", { name: "Corregir corte" }).slice(-1)[0]);
    await screen.findByText(/Corte corregido/i);
    expect(mocks.correctPointCut).toHaveBeenCalledTimes(1);
    expect(mocks.correctPointCut.mock.calls[0][0]).toMatchObject({
      storeId: "store_olivia",
      pointId: POINT.id,
      corteId: "corte_3p",
      lines: [{ productId: "p2", variantId: "v-cafe", markedPriceCents: 68000, soldQty: 2 }],
      writeOffs: [],
    });
    expect(mocks.correctPointCut.mock.calls[0][0].intentId).toBeTruthy();
    // La fecha y la comisión viven en el original: el cliente no las re-envía.
    expect(mocks.correctPointCut.mock.calls[0][0].effectiveDate).toBeUndefined();
    expect(mocks.correctPointCut.mock.calls[0][0].commissionRate).toBeUndefined();
  });

  it("corregir la variante: mover una pieza de Café a Negra viaja en las líneas", async () => {
    withCorteOf3();
    mount();
    fireEvent.click(screen.getByText("Mostrador centro"));
    fireEvent.click(screen.getByRole("tab", { name: "Cortes" }));
    fireEvent.click(screen.getByRole("button", { name: "Corregir corte" }));
    fireEvent.change(screen.getAllByLabelText("Vendidas")[0], { target: { value: "2" } });
    fireEvent.change(screen.getAllByLabelText("Vendidas")[1], { target: { value: "1" } });
    fireEvent.change(screen.getByLabelText("Motivo de la corrección"), { target: { value: "Una era Negra" } });
    fireEvent.click(screen.getAllByRole("button", { name: "Corregir corte" }).slice(-1)[0]);
    await screen.findByText(/Corte corregido/i);
    expect(mocks.correctPointCut.mock.calls[0][0].lines).toEqual([
      { productId: "p2", variantId: "v-cafe", markedPriceCents: 68000, soldQty: 2 },
      { productId: "p2", variantId: "v-negra", markedPriceCents: 68000, soldQty: 1 },
    ]);
  });

  it("una baja sigue distinguiéndose de una venta dentro de la corrección", async () => {
    withCorteOf3();
    mount();
    fireEvent.click(screen.getByText("Mostrador centro"));
    fireEvent.click(screen.getByRole("tab", { name: "Cortes" }));
    fireEvent.click(screen.getByRole("button", { name: "Corregir corte" }));
    fireEvent.change(screen.getAllByLabelText("Vendidas")[0], { target: { value: "2" } });
    fireEvent.click(screen.getByRole("button", { name: "+ Agregar baja" }));
    fireEvent.change(screen.getByLabelText("Cantidad"), { target: { value: "1" } });
    fireEvent.change(screen.getByLabelText("Motivo"), { target: { value: "Dañada en mostrador" } });
    fireEvent.change(screen.getByLabelText("Motivo de la corrección"), { target: { value: "Ajuste de corte" } });
    fireEvent.click(screen.getAllByRole("button", { name: "Corregir corte" }).slice(-1)[0]);
    await screen.findByText(/Corte corregido/i);
    expect(mocks.correctPointCut.mock.calls[0][0].writeOffs).toEqual([
      { productId: "p2", variantId: "v-cafe", markedPriceCents: 68000, qty: 1, reason: "Dañada en mostrador" },
    ]);
  });

  it("permite reducir o anular un corte anterior sin tocar el posterior cobrado", async () => {
    withCorteOf3();
    state.pointOperations = [
      CORTE_3P,
      { ...CORTE_3P, id: "corte_4p", status: "cobrado" as const, confirmedAt: "2026-11-27T09:00:00.000Z", effectiveDate: "2026-11-27" },
    ];
    state.pointEntries[0] = { ...state.pointEntries[0], consumedQty: 6 };
    mount();
    fireEvent.click(screen.getByText("Mostrador centro"));
    fireEvent.click(screen.getByRole("tab", { name: "Cortes" }));
    expect(screen.getByRole("button", { name: "Anular corte" })).toBeTruthy();
    // #583 code review (Mayor): el cobro es una vía independiente — un corte
    // por cobrar CON movimientos posteriores conserva su ruta de cobro.
    expect(screen.getByRole("button", { name: "Registrar cobro" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Corregir corte (sólo reducir)" }));
    expect(screen.getAllByLabelText("Vendidas")).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "+ Agregar baja" })).toBeNull();
    // The original had no write-offs and none can be added: no empty Bajas block.
    expect(screen.queryByText("Bajas (daño o pérdida)")).toBeNull();
    const input = screen.getByLabelText("Vendidas");
    fireEvent.change(input, { target: { value: "4" } });
    fireEvent.change(screen.getByLabelText("Motivo de la corrección"), { target: { value: "Error de cantidad" } });
    const confirm = screen.getAllByRole("button", { name: "Corregir corte" }).slice(-1)[0];
    expect(confirm).toBeDisabled();
    fireEvent.change(input, { target: { value: "2" } });
    expect(screen.getByText(/Quedan 9 piezas/)).toBeTruthy();
    fireEvent.click(confirm);
    await screen.findByText(/Corte corregido/i);
    expect(mocks.correctPointCut).toHaveBeenCalledWith(expect.objectContaining({
      corteId: CORTE_3P.id,
      lines: [{ productId: "p2", variantId: "v-cafe", markedPriceCents: 68000, soldQty: 2 }],
    }));
  });

  it("#594: el rechazo de la corrección se lee dentro del diálogo y conserva la captura", async () => {
    withCorteOf3();
    mocks.correctPointCut.mockRejectedValueOnce(
      Object.assign(new Error("Hay movimientos posteriores. Solo puedes reducir las piezas registradas de este corte. [400]"), { code: "functions/failed-precondition" })
    );
    mount();
    fireEvent.click(screen.getByText("Mostrador centro"));
    fireEvent.click(screen.getByRole("tab", { name: "Cortes" }));
    fireEvent.click(screen.getByRole("button", { name: "Corregir corte" }));
    fireEvent.change(screen.getAllByLabelText("Vendidas")[0], { target: { value: "2" } });
    fireEvent.change(screen.getByLabelText("Motivo de la corrección"), { target: { value: "Eran 2, no 3" } });
    fireEvent.click(screen.getAllByRole("button", { name: "Corregir corte" }).slice(-1)[0]);

    const dialog = screen.getByRole("dialog", { name: "Corregir corte" });
    // Readable: the SDK's trailing "[400]" does not reach the dialog.
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "Hay movimientos posteriores. Solo puedes reducir las piezas registradas de este corte."
    );
    expect(within(dialog).getByRole("alert")).toHaveTextContent(/^Hay movimientos posteriores\. Solo puedes reducir las piezas registradas de este corte\.$/);
    expect((within(dialog).getAllByLabelText("Vendidas")[0] as HTMLInputElement).value).toBe("2");
    expect(within(dialog).getByLabelText("Motivo de la corrección")).toHaveValue("Eran 2, no 3");
    expect(mocks.correctPointCut).toHaveBeenCalledTimes(1);
  });

  it("#594: la vista previa de la corrección sólo cuenta las entradas disponibles en la fecha del corte", () => {
    withCorteOf3();
    // Café only ever had three pieces on the cut's date; ten more arrived later.
    state.pointEntries[0] = { ...state.pointEntries[0], quantity: 3 } as PointEntry;
    state.pointEntries.push({
      ...state.pointEntries[1], id: "pe-cafe-tarde", variantId: "v-cafe", variantColor: "Café",
      entryDate: "2026-12-02", quantity: 10, consumedQty: 0,
    } as PointEntry);
    mount();
    fireEvent.click(screen.getByText("Mostrador centro"));
    fireEvent.click(screen.getByRole("tab", { name: "Cortes" }));
    fireEvent.click(screen.getByRole("button", { name: "Corregir corte" }));
    expect(screen.getByText(/3 disponibles/)).toBeTruthy();
    fireEvent.change(screen.getAllByLabelText("Vendidas")[0], { target: { value: "4" } });
    // The callable refuses what the cut's date cannot cover: the preview says so first.
    expect(screen.getByText(/faltan 1/)).toBeTruthy();
    const confirm = screen.getAllByRole("button", { name: "Corregir corte" }).slice(-1)[0];
    expect(confirm).toBeDisabled();
  });

  it("el resumen habla de una sola pieza que queda en el punto", () => {
    withCorteOf3();
    // Café's lot holds five pieces and the Negra lot is fully sold: what can
    // remain at the point is Café's alone.
    state.pointEntries[0] = { ...state.pointEntries[0], quantity: 5 } as PointEntry;
    state.pointEntries[1] = { ...state.pointEntries[1], consumedQty: 4 } as PointEntry;
    mount();
    fireEvent.click(screen.getByText("Mostrador centro"));
    fireEvent.click(screen.getByRole("tab", { name: "Cortes" }));
    fireEvent.click(screen.getByRole("button", { name: "Corregir corte" }));
    fireEvent.change(screen.getAllByLabelText("Vendidas")[0], { target: { value: "4" } });
    expect(screen.getByText(/Quedan 1 pieza en el punto/)).toBeTruthy();
    fireEvent.change(screen.getAllByLabelText("Vendidas")[0], { target: { value: "3" } });
    expect(screen.getByText(/Quedan 2 piezas en el punto/)).toBeTruthy();
  });

  it("un corte por cobrar de un mes cerrado conserva su ruta de cobro aunque no se pueda corregir", async () => {
    withCorteOf3();
    mocks.closes = [{ period: "2026-11" }];
    mount();
    fireEvent.click(screen.getByText("Mostrador centro"));
    fireEvent.click(screen.getByRole("tab", { name: "Cortes" }));
    await screen.findByText(/cierre autorizado/i);
    expect(screen.queryByRole("button", { name: "Corregir corte" })).toBeNull();
    expect(screen.getByRole("button", { name: "Registrar cobro" })).toBeTruthy();
  });

  it("corte cobrado: informa el motivo; un punto sin cortes no muestra la sección", () => {
    withCorteOf3();
    state.pointOperations = [{ ...CORTE_3P, status: "cobrado" as const }];
    mount();
    fireEvent.click(screen.getByText("Mostrador centro"));
    fireEvent.click(screen.getByRole("tab", { name: "Cortes" }));
    expect(screen.queryByRole("button", { name: "Corregir corte" })).toBeNull();
    expect(screen.getByText(/cobro registrado/i)).toBeTruthy();
    // Sin cortes: la sección no existe (no es lo mismo «sin cortes» que «no elegible»).
    state.pointOperations = [];
    cleanup();
    mount();
    fireEvent.click(screen.getByText("Mostrador centro"));
    fireEvent.click(screen.getByRole("tab", { name: "Cortes" }));
    expect(screen.queryByText("Cortes del punto")).toBeNull();
  });

  it("el motivo de la corrección queda consultable en la fila del corte que reemplazó", () => {
    withCorteOf3();
    state.pointOperations = [
      { ...CORTE_3P, status: "anulado" as const, replacedByCorteId: "corte_corr_m1" },
      { id: "corr_m1", storeId: "store_olivia", pointId: POINT.id, kind: "correccion" as const, intentionId: "i", corteId: "corte_3p", newCorteId: "corte_corr_m1", motive: "Eran 2 piezas, no 3", confirmedBy: "u1", confirmedAt: "2026-11-26T13:00:00.000Z" },
      { ...CORTE_3P, id: "corte_corr_m1", status: "pendiente_de_cobro" as const, replacesCorteId: "corte_3p", confirmedAt: "2026-11-26T13:00:00.000Z" },
    ];
    mount();
    fireEvent.click(screen.getByText("Mostrador centro"));
    fireEvent.click(screen.getByRole("tab", { name: "Cortes" }));
    expect(screen.getByText(/Este corte ya está anulado\. Motivo: Eran 2 piezas, no 3/)).toBeTruthy();
  });

  it("#594: un reemplazo conserva el lugar del corte original; con un corte posterior sólo se puede reducir", () => {
    withCorteOf3();
    // The original sold three on the 26th; another cut landed on the 27th at
    // 09:00 and the correction that left two pieces came at 10:00.
    const reducido = {
      ...CORTE_3P,
      lines: [{ productId: "p2", variantId: "v-cafe", markedPriceCents: 68000, soldQty: 2 }],
      saleAllocations: [{ lineIndex: 0, allocations: [{ entryId: "pe-cafe", quantity: 2 }] }],
    };
    state.pointOperations = [
      { ...CORTE_3P, status: "anulado" as const, replacedByCorteId: "corte_corr_m1" },
      {
        ...CORTE_3P, id: "corte_later", status: "cobrado" as const, effectiveDate: "2026-11-27", confirmedAt: "2026-11-27T09:00:00.000Z",
        lines: [{ productId: "p2", variantId: "v-negra", markedPriceCents: 68000, soldQty: 1 }],
        saleAllocations: [{ lineIndex: 0, allocations: [{ entryId: "pe-negra", quantity: 1 }] }],
      },
      { id: "corr_m1", storeId: "store_olivia", pointId: POINT.id, kind: "correccion" as const, intentionId: "i", corteId: "corte_3p", newCorteId: "corte_corr_m1", motive: "Eran 2 piezas, no 3", confirmedBy: "u1", confirmedAt: "2026-11-27T10:00:00.000Z" },
      { ...reducido, id: "corte_corr_m1", status: "pendiente_de_cobro" as const, replacesCorteId: "corte_3p", confirmedAt: "2026-11-27T10:00:00.000Z" },
    ];
    state.pointEntries[0] = { ...state.pointEntries[0], consumedQty: 2 } as PointEntry;
    state.pointEntries[1] = { ...state.pointEntries[1], consumedQty: 1 } as PointEntry;
    mount();
    fireEvent.click(screen.getByText("Mostrador centro"));
    fireEvent.click(screen.getByRole("tab", { name: "Cortes" }));
    // Only the replacement is still correctable: the original is annulled and the later cut is paid.
    fireEvent.click(screen.getByRole("button", { name: "Corregir corte (sólo reducir)" }));
    // The same limit as on its original: the replacement can only be reduced.
    expect(screen.getByText("Puedes reducir las piezas de este corte. Los movimientos posteriores conservan sus piezas.")).toBeTruthy();
    expect(screen.getByText(/2 en el corte/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "+ Agregar baja" })).toBeNull();
    fireEvent.change(screen.getByLabelText("Vendidas"), { target: { value: "3" } });
    expect(screen.getByRole("alert")).toHaveTextContent(/respeta las cantidades del corte original cuando haya movimientos posteriores/);
    expect(screen.getAllByRole("button", { name: "Corregir corte" }).slice(-1)[0]).toBeDisabled();
  });

  it("doble envío: mientras confirma el botón se deshabilita y no hay segunda llamada", async () => {
    withCorteOf3();
    mount();
    fireEvent.click(screen.getByText("Mostrador centro"));
    fireEvent.click(screen.getByRole("tab", { name: "Cortes" }));
    fireEvent.click(screen.getByRole("button", { name: "Corregir corte" }));
    fireEvent.change(screen.getAllByLabelText("Vendidas")[0], { target: { value: "2" } });
    fireEvent.change(screen.getByLabelText("Motivo de la corrección"), { target: { value: "Eran 2" } });
    let release: (value: unknown) => void = () => {};
    mocks.correctPointCut.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    const confirm = screen.getAllByRole("button", { name: "Corregir corte" }).slice(-1)[0];
    fireEvent.click(confirm);
    expect(confirm).toBeDisabled();
    fireEvent.click(confirm);
    release({ corrected: true });
    await screen.findByText(/Corte corregido/i);
    expect(mocks.correctPointCut).toHaveBeenCalledTimes(1);
  });

  it("reintento tras respuesta perdida: MISMO intentId, captura intacta y «ya aplicada» cierra sin duplicar", async () => {
    withCorteOf3();
    mount();
    fireEvent.click(screen.getByText("Mostrador centro"));
    fireEvent.click(screen.getByRole("tab", { name: "Cortes" }));
    fireEvent.click(screen.getByRole("button", { name: "Corregir corte" }));
    fireEvent.change(screen.getAllByLabelText("Vendidas")[0], { target: { value: "2" } });
    fireEvent.change(screen.getByLabelText("Motivo de la corrección"), { target: { value: "Eran 2" } });
    mocks.correctPointCut.mockRejectedValueOnce(new Error("Network request failed"));
    fireEvent.click(screen.getAllByRole("button", { name: "Corregir corte" }).slice(-1)[0]);
    await screen.findByText(/Network request failed/i);
    // La captura sobrevive al fallo: nada se recaptura.
    expect((screen.getAllByLabelText("Vendidas")[0] as HTMLInputElement).value).toBe("2");
    expect((screen.getByLabelText("Motivo de la corrección") as HTMLInputElement).value).toBe("Eran 2");
    mocks.correctPointCut.mockResolvedValueOnce({ corrected: false, alreadyApplied: true, corteId: "corte_corr_n1" });
    fireEvent.click(screen.getAllByRole("button", { name: "Corregir corte" }).slice(-1)[0]);
    await screen.findByText(/ya estaba aplicada/i);
    expect(mocks.correctPointCut).toHaveBeenCalledTimes(2);
    const [first, second] = mocks.correctPointCut.mock.calls;
    expect(second[0].intentId).toBe(first[0].intentId);
    expect(first[0].intentId).toBeTruthy();
  });

  it("el rechazo del servidor conserva la captura y explica el impedimento", async () => {
    withCorteOf3();
    mount();
    fireEvent.click(screen.getByText("Mostrador centro"));
    fireEvent.click(screen.getByRole("tab", { name: "Cortes" }));
    fireEvent.click(screen.getByRole("button", { name: "Corregir corte" }));
    fireEvent.change(screen.getAllByLabelText("Vendidas")[0], { target: { value: "2" } });
    fireEvent.change(screen.getByLabelText("Motivo de la corrección"), { target: { value: "Eran 2" } });
    mocks.correctPointCut.mockRejectedValueOnce(new Error("Hay movimientos posteriores en este punto."));
    fireEvent.click(screen.getAllByRole("button", { name: "Corregir corte" }).slice(-1)[0]);
    await screen.findByText(/movimientos posteriores en este punto/i);
    // El diálogo sigue abierto con la captura: el fallo no anonada nada.
    expect((screen.getAllByLabelText("Vendidas")[0] as HTMLInputElement).value).toBe("2");
  });
});

describe("#574 ficha del punto: vista propia, columnas y búsqueda", () => {
  const VITRINA = "store_olivia__vitrina";
  const MOSTRADOR = "store_olivia__mostrador";

  const COLLAR = "Collar Baúl Vintage con Dije de Moneda Antigua y Cadena Eslabón Largo";
  const RELOJ = "Reloj de Bolsillo con Tapa Grabada y Cadena Extra Larga";
  const ARETES = "Aretes Largos de Aro con Cuentas de Vidrio Soplado Artesanal";

  function pointDoc(id: string, name: string) {
    return {
      id,
      storeId: "store_olivia",
      name,
      active: true,
      priceTierId: "t_retail",
      createdAt: NOW,
      updatedAt: NOW,
    };
  }

  function entryDoc(id: string, extra: Partial<PointEntry> = {}): PointEntry {
    return {
      id,
      storeId: "store_olivia",
      pointId: VITRINA,
      productId: "p1",
      productName: "Producto",
      quantity: 3,
      consumedQty: 0,
      markedPriceCents: 12000,
      entryDate: "2026-11-12",
      createdAt: NOW,
      updatedAt: NOW,
      ...extra,
    } as PointEntry;
  }

  beforeEach(() => {
    state.points = [pointDoc(VITRINA, "Vitrina fondo"), pointDoc(MOSTRADOR, "Mostrador entrada")];
    state.pointEntries = [
      entryDoc("e1", { productId: "p1", productName: COLLAR, variantId: "v_champan", variantColor: "Dorado champán", quantity: 5, consumedQty: 1, markedPriceCents: 22000, unitCostCents: 8000, entryDate: "2026-11-03" }),
      entryDoc("e2", { productId: "p1", productName: COLLAR, variantId: "v_rhodium", variantColor: "Plateado rhodium", quantity: 3, markedPriceCents: 22000, unitCostCents: 8200, entryDate: "2026-11-03" }),
      entryDoc("e3", { productId: "p_reloj", productName: RELOJ, quantity: 4, markedPriceCents: 12000, unitCostCents: 4500, entryDate: "2026-11-10" }),
      entryDoc("e4", { productId: "p_aretes", productName: ARETES, variantId: "v_turquesa", variantColor: "Turquesa hilado a mano", quantity: 2, markedPriceCents: 9500, entryDate: "2026-11-17" }),
      entryDoc("e5", { productId: "p_reloj", productName: RELOJ, quantity: 2, markedPriceCents: 12500, unitCostCents: 4500, entryDate: "2026-11-24" }),
    ];
    state.pointOperations = [];
    state.pointExhibitors = [];
  });

  const abrirVitrina = () => {
    fireEvent.click(screen.getByText("Vitrina fondo"));
  };

  it("1a. seleccionar un punto abre su propia ficha y «Volver a puntos» regresa al listado", async () => {
    mount();
    expect(screen.getByText("Vitrina fondo")).toBeInTheDocument();
    expect(screen.getByText("Mostrador entrada")).toBeInTheDocument();
    abrirVitrina();
    // La ficha es la vista: el otro punto ya no está a la vista.
    expect(screen.queryByText("Mostrador entrada")).toBeNull();
    expect(screen.getByRole("button", { name: "Volver a puntos" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Volver a puntos" }));
    expect(await screen.findByText("Mostrador entrada")).toBeInTheDocument();
    expect(screen.getByText("Vitrina fondo")).toBeInTheDocument();
  });

  it("regresa al filtro del listado y devuelve el foco al punto de origen", async () => {
    mount();
    fireEvent.change(screen.getByLabelText("Buscar puntos"), { target: { value: "Vitrina" } });
    expect(screen.queryByText("Mostrador entrada")).toBeNull();
    abrirVitrina();
    expect(window.location.pathname).toBe(`/ventas/puntos/${VITRINA}`);
    fireEvent.click(screen.getByRole("button", { name: "Volver a puntos" }));
    expect(await screen.findByLabelText("Buscar puntos")).toHaveValue("Vitrina");
    expect(screen.getByRole("button", { name: /Vitrina fondo/ })).toHaveFocus();
    expect(screen.queryByText("Mostrador entrada")).toBeNull();
  });

  it("una visita directa abre solo ese punto y ofrece volver al listado", () => {
    window.history.replaceState({}, "", `/ventas/puntos/${VITRINA}`);
    mount();
    expect(screen.queryByText("Mostrador entrada")).toBeNull();
    expect(screen.getByText("Vitrina fondo")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Volver a puntos" }));
    expect(screen.getByText("Mostrador entrada")).toBeInTheDocument();
    // Nothing remembers where the operator came from: the search is where she continues.
    expect(screen.getByLabelText("Buscar puntos")).toHaveFocus();
  });

  it("la captura de una entrega de exhibidores no viaja a otro punto por el historial", async () => {
    mount();
    abrirVitrina();
    fireEvent.click(screen.getByRole("tab", { name: "Exhibidores" }));
    fireEvent.click(screen.getByRole("button", { name: "Registrar entrega" }));
    fireEvent.change(screen.getByLabelText("Exhibidor"), { target: { value: "Tabla plegable" } });
    fireEvent.change(screen.getByLabelText("Piezas"), { target: { value: "3" } });

    window.history.back();
    fireEvent.click(await screen.findByRole("button", { name: /Mostrador entrada/ }));
    await screen.findByRole("tab", { name: "Exhibidores" });
    fireEvent.click(screen.getByRole("tab", { name: "Exhibidores" }));
    fireEvent.click(screen.getByRole("button", { name: "Registrar entrega" }));

    expect(screen.getByLabelText("Exhibidor")).toHaveValue("");
    expect(screen.getByLabelText("Piezas")).toHaveValue("");
  });

  it("cambiar de ficha por el historial no reutiliza el nombre que se estaba editando", async () => {
    mount();
    abrirVitrina();
    fireEvent.click(screen.getByRole("button", { name: "Editar punto" }));
    const first = screen.getByRole("dialog", { name: "Editar punto" });
    fireEvent.change(within(first).getByLabelText(/Nombre del punto/), { target: { value: "Captura anterior" } });

    window.history.back();
    await screen.findByRole("button", { name: /Mostrador entrada/ });
    window.history.forward();
    await screen.findByRole("button", { name: "Volver a puntos" });
    expect(screen.queryByRole("dialog", { name: "Editar punto" })).toBeNull();

    window.history.back();
    fireEvent.click(await screen.findByRole("button", { name: /Mostrador entrada/ }));

    expect(screen.queryByRole("dialog", { name: "Editar punto" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Editar punto" }));
    expect(screen.getByLabelText(/Nombre del punto/)).toHaveValue("Mostrador entrada");
    expect(mocks.renamePoint).not.toHaveBeenCalled();
  });

  it("conserva el nombre capturado para reintentar si falla el guardado", async () => {
    mocks.renamePoint.mockRejectedValueOnce(new Error("unavailable"));
    mount();
    abrirVitrina();
    fireEvent.click(screen.getByRole("button", { name: "Editar punto" }));
    const dialog = screen.getByRole("dialog", { name: "Editar punto" });
    const name = within(dialog).getByLabelText(/Nombre del punto/);
    fireEvent.change(name, { target: { value: "Vitrina nueva" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar" }));

    await screen.findByText(/No se pudo renombrar/);
    expect(name).toHaveValue("Vitrina nueva");
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar" }));
    await screen.findByText(/Punto renombrado/);
    expect(mocks.renamePoint).toHaveBeenCalledTimes(2);
  });

  it("al volver tras renombrar, muestra y enfoca el punto aunque su nombre anterior fuera el filtro", async () => {
    mocks.renamePoint.mockImplementationOnce(async ({ pointId, name }: { pointId: string; name: string }) => {
      state.points = state.points.map((point) => point.id === pointId ? { ...point, name } : point);
      return true;
    });
    mount();
    fireEvent.change(screen.getByLabelText("Buscar puntos"), { target: { value: "Vitrina fondo" } });
    abrirVitrina();
    fireEvent.click(screen.getByRole("button", { name: "Editar punto" }));
    const dialog = screen.getByRole("dialog", { name: "Editar punto" });
    fireEvent.change(within(dialog).getByLabelText(/Nombre del punto/), { target: { value: "Rincón norte" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar" }));
    await screen.findByText(/Punto renombrado/);

    fireEvent.click(screen.getByRole("button", { name: "Volver a puntos" }));

    expect(await screen.findByRole("button", { name: /Rincón norte/ })).toHaveFocus();
    const query = screen.getByLabelText("Buscar puntos");
    expect(query).toHaveValue("Rincón norte");
    fireEvent.change(query, { target: { value: "Mostrador" } });
    expect(query).toHaveValue("Mostrador");
    expect(screen.getByRole("button", { name: /Mostrador entrada/ })).toBeInTheDocument();

    window.history.forward();
    await screen.findByRole("heading", { name: "Rincón norte" });
    window.history.back();
    expect(await screen.findByLabelText("Buscar puntos")).toHaveValue("Mostrador");
  });

  it("al recargar una ficha abierta desde el listado, volver usa la entrada anterior", async () => {
    const original = mount();
    abrirVitrina();
    expect(window.history.state).toMatchObject({ fromPointList: true });
    const historyLength = window.history.length;

    original.unmount();
    mount();
    expect(screen.getByText("Vitrina fondo")).toBeInTheDocument();
    expect(screen.queryByText("Mostrador entrada")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Volver a puntos" }));

    expect(await screen.findByText("Mostrador entrada")).toBeInTheDocument();
    expect(window.location.pathname).toBe("/ventas/puntos");
    expect(window.history.length).toBe(historyLength);
    expect(screen.getByLabelText("Buscar puntos")).toHaveFocus();
  });

  it("la ruta directa de un punto ajeno no expone su ficha ni la mezcla con el listado", () => {
    const foreignPoint = { ...pointDoc("store_other__private", "Vitrina privada"), storeId: "store_other" };
    state.points.push(foreignPoint);
    window.history.replaceState({}, "", `/ventas/puntos/${foreignPoint.id}`);

    mount();

    expect(screen.getByText("Punto de venta no encontrado")).toBeInTheDocument();
    expect(screen.queryByText("Vitrina privada")).toBeNull();
    expect(screen.queryByRole("tablist")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Volver a puntos" }));
    expect(screen.getByText("Vitrina fondo")).toBeInTheDocument();
    expect(screen.queryByText("Vitrina privada")).toBeNull();
  });

  it("repetir Atrás y Adelante vuelve a enfocar el mismo punto del listado", async () => {
    mount();
    fireEvent.change(screen.getByLabelText("Buscar puntos"), { target: { value: "Vitrina" } });
    abrirVitrina();
    window.history.back();
    expect(await screen.findByRole("button", { name: /Vitrina fondo/ })).toHaveFocus();
    window.history.forward();
    expect(await screen.findByRole("button", { name: "Volver a puntos" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Volver a puntos" }));

    expect(await screen.findByRole("button", { name: /Vitrina fondo/ })).toHaveFocus();
    expect(screen.getByLabelText("Buscar puntos")).toHaveValue("Vitrina");
  });

  it("conserva el filtro si el listado vuelve a montarse al regresar desde otro módulo", () => {
    const listing = mount();
    fireEvent.change(screen.getByLabelText("Buscar puntos"), { target: { value: "Vitrina" } });
    listing.unmount();

    mount();

    expect(screen.getByLabelText("Buscar puntos")).toHaveValue("Vitrina");
    expect(screen.queryByText("Mostrador entrada")).toBeNull();

  });

  it("desde el listado desplazado abre la cabecera y vuelve al punto de origen", async () => {
    const scroll = Object.getOwnPropertyDescriptor(window, "scrollY")!;
    let y = 640;
    Object.defineProperty(window, "scrollY", { get: () => y, configurable: true });
    const scrollTo = vi.spyOn(window, "scrollTo").mockImplementation((position?: ScrollToOptions | number, top?: number) => {
      y = typeof position === "number" ? (top ?? 0) : (position?.top ?? 0);
    });
    try {
      mount();
      abrirVitrina();
      const heading = await screen.findByRole("heading", { name: "Vitrina fondo" });
      await waitFor(() => {
        expect(y).toBe(0);
        expect(heading).toHaveFocus();
      });
      y = 110;
      fireEvent.click(screen.getByRole("button", { name: "Volver a puntos" }));
      await waitFor(() => {
        expect(y).toBe(640);
        expect(screen.getByRole("button", { name: /Vitrina fondo/ })).toHaveFocus();
      });
    } finally {
      scrollTo.mockRestore();
      Object.defineProperty(window, "scrollY", scroll);
    }
  });

  it("busca puntos sin distinguir mayúsculas ni acentos y avisa cuando no hay coincidencias", () => {
    state.points = [...state.points, pointDoc("store_olivia__pacifica", "Vitrina pacífico")];
    mount();
    const search = screen.getByLabelText("Buscar puntos");
    fireEvent.change(search, { target: { value: "VITRINA" } });
    expect(screen.getByText("Vitrina fondo")).toBeInTheDocument();
    expect(screen.getByText("Vitrina pacífico")).toBeInTheDocument();
    expect(screen.queryByText("Mostrador entrada")).toBeNull();
    fireEvent.change(search, { target: { value: "pacifico" } });
    expect(screen.queryByText("Vitrina fondo")).toBeNull();
    expect(screen.getByText("Vitrina pacífico")).toBeInTheDocument();
    fireEvent.change(search, { target: { value: "otra vitrina" } });
    expect(screen.getByText("No hay coincidencias")).toBeInTheDocument();
  });

  it("si la búsqueda sigue encontrando al punto renombrado, se conserva tal cual", async () => {
    const vitrina = state.points.find((point) => point.name === "Vitrina fondo")!;
    mocks.renamePoint.mockImplementationOnce(async ({ name }: { name: string }) => {
      state.points = state.points.map((point) => (point.id === vitrina.id ? { ...point, name } : point));
      return true;
    });
    mount();
    fireEvent.change(screen.getByLabelText("Buscar puntos"), { target: { value: "vitrina" } });
    abrirVitrina();
    fireEvent.click(screen.getByRole("button", { name: "Editar punto" }));
    fireEvent.change(screen.getByLabelText(/Nombre del punto/), { target: { value: "Vitrina norte" } });
    fireEvent.click(screen.getByRole("button", { name: "Guardar" }));
    await screen.findByRole("heading", { name: "Vitrina norte" });
    fireEvent.click(screen.getByRole("button", { name: "Volver a puntos" }));

    expect(await screen.findByLabelText("Buscar puntos")).toHaveValue("vitrina");
    expect(screen.getByRole("button", { name: /Vitrina norte/ })).toHaveFocus();
  });

  it("la captura de un corte queda en blanco al cambiar de punto aunque coincidan variante y precio", async () => {
    state.pointEntries.push({ ...state.pointEntries[0], id: "same-variant", pointId: MOSTRADOR });
    mount();
    abrirVitrina();
    fireEvent.click(await screen.findByRole("button", { name: /^Registrar corte$/ }));
    fireEvent.change(screen.getAllByLabelText("Vendidas")[0], { target: { value: "3" } });
    fireEvent.click(screen.getByRole("button", { name: "Volver a puntos" }));
    // #608: salir con captura pide la decisión explícita antes de descartar.
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Descartar y salir" }));
    fireEvent.click(await screen.findByRole("button", { name: /Mostrador entrada/ }));

    expect(await screen.findByRole("button", { name: /^Registrar corte$/ })).toBeInTheDocument();
    expect(screen.queryByLabelText("Vendidas")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /^Registrar corte$/ }));
    expect(screen.getByLabelText("Vendidas")).toHaveValue("");
    expect(mocks.registerPointCut).not.toHaveBeenCalled();
  });

  it("al volver desde un punto recién creado enfoca el botón que abrió el alta", async () => {
    mocks.savePoint.mockImplementation(async (point: { id: string }) => {
      state.points = [...state.points, point as never];
    });
    mount();
    fireEvent.click(screen.getByRole("button", { name: "+ Nuevo punto" }));
    fireEvent.change(screen.getByLabelText("Nombre del punto"), { target: { value: "Mostrador nuevo" } });
    fireEvent.click(screen.getByRole("button", { name: "Crear punto" }));
    await screen.findByRole("heading", { name: "Mostrador nuevo" });
    fireEvent.click(screen.getByRole("button", { name: "Volver a puntos" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "+ Nuevo punto" })).toHaveFocus());
  });

  it.each([0, 320])("1b. «Volver a puntos» restaura la posición %i tras volver al listado", async (target) => {
    const detailScroll = target === 0 ? 48 : 0;
    let y = target;
    let interrupted = true;
    const scrollTo = vi.fn(({ top = 0 }: ScrollToOptions) => {
      y = interrupted ? detailScroll : top;
      interrupted = false;
    });
    const originalScrollY = Object.getOwnPropertyDescriptor(window, "scrollY")!;
    const originalScrollTo = Object.getOwnPropertyDescriptor(window, "scrollTo")!;
    Object.defineProperty(window, "scrollY", { get: () => y, configurable: true });
    Object.defineProperty(window, "scrollTo", { value: scrollTo, configurable: true });
    try {
      mount();
      abrirVitrina();
      y = detailScroll;
      fireEvent.click(screen.getByRole("button", { name: "Volver a puntos" }));
      expect(scrollTo).not.toHaveBeenCalled();
      await waitFor(() => {
        expect(y).toBe(target);
        expect(scrollTo.mock.calls.length).toBeGreaterThanOrEqual(2);
      });
    } finally {
      Object.defineProperty(window, "scrollY", originalScrollY);
      Object.defineProperty(window, "scrollTo", originalScrollTo);
    }
  });

  it("1c. crear un punto desde dentro de una ficha conserva la posición del listado al volver", async () => {
    let y = 120;
    const landed: number[] = [];
    Object.defineProperty(window, "scrollY", { get: () => y, configurable: true });
    Object.defineProperty(window, "scrollTo", {
      // Cubre ambas formas: scrollTo(x, y) (Dialog) y scrollTo({top}) (re-aterrizaje).
      value: (arg: number | { top?: number }, second?: number) => {
        const top = second ?? (typeof arg === "number" ? arg : (arg.top ?? 0));
        landed.push(top);
        y = top;
      },
      configurable: true,
    });
    mocks.savePoint.mockImplementation(async (point: { id: string }) => {
      // Nueva referencia: el useMemo de la pantalla compara por identidad.
      mocks.state!.points = [...mocks.state!.points, point as never];
    });
    mount();
    abrirVitrina(); // guarda la posición del listado: 120
    y = 480; // la ficha se desplazó; crear desde aquí no debe pisar el 120
    fireEvent.click(screen.getByRole("button", { name: "+ Nuevo punto" }));
    fireEvent.change(screen.getByLabelText("Nombre del punto"), { target: { value: "Mostrador nuevo" } });
    fireEvent.click(screen.getByRole("button", { name: "Crear punto" }));
    await screen.findByText(/creado/i);
    fireEvent.click(screen.getByRole("button", { name: "Volver a puntos" }));
    // El Dialog de creación restaura su propia posición (480) al cerrarse;
    // tras «Volver a puntos» el listado queda en 120, la posición original.
    await waitFor(() => expect(landed[landed.length - 1]).toBe(120), { timeout: 2000 });
    Object.defineProperty(window, "scrollY", { value: 0, configurable: true });
    Object.defineProperty(window, "scrollTo", { value: () => {}, configurable: true });
  });

  it("1d. con la captura de corte abierta sólo existe un campo «Buscar»", () => {
    mount();
    abrirVitrina();
    expect(screen.getAllByLabelText("Buscar").length).toBe(1);
    fireEvent.click(screen.getByRole("button", { name: "Registrar corte" }));
    // La captura trae su propia búsqueda: la de la ficha se retira para no
    // convivir dos campos con la misma etiqueta.
    expect(screen.getAllByLabelText("Buscar").length).toBe(1);
    expect(screen.getByLabelText("Buscar").closest("div")?.textContent).not.toContain("Producto o variante");
  });

  it("2. escritorio: encabezados de columna estables y cifras a la derecha", () => {
    mount();
    abrirVitrina();
    const encabezados = ["Producto y variante", "Disponibles", "Precio marcado", "Costo unitario", "Fecha de entrada"];
    for (const nombre of encabezados) {
      expect(screen.getByRole("columnheader", { name: nombre })).toBeInTheDocument();
    }
    for (const nombre of encabezados.slice(1)) {
      expect(screen.getByRole("columnheader", { name: nombre }).className).toContain("text-right");
    }
    // Disponibles con consumo muestra el disponible de la entrada (4 de 5).
    expect(screen.getAllByText(/^4( de 5)?$/).length).toBeGreaterThan(0);
    // El costo pendiente se nombra dentro de la ficha.
    expect(screen.getAllByText(/costo pendiente/i).length).toBeGreaterThan(0);
  });

  it("3. móvil: renglones con etiquetas claras y variante completa", () => {
    mount();
    abrirVitrina();
    // Cada renglón móvil etiqueta sus cifras (además del encabezado de tabla).
    for (const etiqueta of ["Disponibles", "Precio marcado", "Fecha de entrada"]) {
      expect(screen.getAllByText(etiqueta).length).toBeGreaterThanOrEqual(2);
    }
    // Las variantes largas se leen completas en ambas presentaciones.
    const dorado = screen.getAllByText("Dorado champán");
    expect(dorado.length).toBeGreaterThan(0);
    for (const elemento of dorado) {
      expect(elemento.className).not.toContain("truncate");
    }
    expect(screen.getAllByText("Turquesa hilado a mano").length).toBeGreaterThan(0);
  });

  it("4a. la búsqueda de la ficha encuentra por producto o variante; sin resultados lo dice", () => {
    mount();
    abrirVitrina();
    const buscar = screen.getByPlaceholderText("Producto o variante…");
    // Por variante: sólo la entrada con esa variante.
    fireEvent.change(buscar, { target: { value: "champan" } });
    expect(screen.getAllByText("Dorado champán").length).toBeGreaterThan(0);
    expect(screen.queryByText("Plateado rhodium")).toBeNull();
    // Por producto: ambas variantes del collar, sin el resto.
    fireEvent.change(buscar, { target: { value: "collar baúl" } });
    expect(screen.getAllByText("Dorado champán").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Plateado rhodium").length).toBeGreaterThan(0);
    expect(screen.queryByText(RELOJ)).toBeNull();
    // Sin coincidencias.
    fireEvent.change(buscar, { target: { value: "noexiste" } });
    expect(screen.getByText(/sin resultados/i)).toBeInTheDocument();
  });

  it("4b. abrir → leer → surtir → volver conserva contexto, totales e historial", async () => {
    mount();
    abrirVitrina();
    // Leer: totales del punto dentro de la ficha (15 = 4+3+4+2+2 disponibles).
    expect(screen.getAllByText(/Valor al precio marcado/).length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText(/Valor al costo/).length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText("15 piezas")).toBeInTheDocument();
    // Surtir: se abre el diálogo del almacén y se cancela sin mover nada.
    fireEvent.click(screen.getByRole("button", { name: "Surtir del almacén" }));
    const dialogo = screen.getByRole("dialog");
    expect(dialogo).toBeInTheDocument();
    fireEvent.click(within(dialogo).getByRole("button", { name: "Cancelar" }));
    // La ficha sigue abierta con su historial completo.
    expect(screen.getByRole("button", { name: "Volver a puntos" })).toBeInTheDocument();
    expect(screen.getAllByText("Dorado champán").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Plateado rhodium").length).toBeGreaterThan(0);
    expect(mocks.stockPoint).not.toHaveBeenCalled();
    // Volver y reabrir: el contexto del punto se conserva.
    fireEvent.click(screen.getByRole("button", { name: "Volver a puntos" }));
    expect(await screen.findByText("Mostrador entrada")).toBeInTheDocument();
    abrirVitrina();
    expect(screen.getAllByText("Dorado champán").length).toBeGreaterThan(0);
  });

  it("regresión: la ficha vacía sigue ofreciendo su surtido inicial en la vista propia", () => {
    mount();
    fireEvent.click(screen.getByText("Mostrador entrada"));
    expect(screen.getByRole("button", { name: "Volver a puntos" })).toBeInTheDocument();
    expect(screen.getByText("Este punto todavía no tiene mercancía")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Usar como surtido inicial" })).toBeInTheDocument();
  });
});

// #574 × #583 — regression of the crossing: the ficha became its own view
// (#574) while «Corregir corte» and the registros landed on that same ficha
// (#583). Both must compose: the full visita (corte → retiro → resurtido) and
// the correction of the last eligible corte happen FROM the own view, keep it
// open, and keep its context (historial, búsqueda, regreso al listado).
describe("#609 «Retirar» y la captura del corte distinguen la variante sin cortar el nombre", () => {
  const LONG_NAME = "Collar Baúl Vintage con Dije de Molino";
  function withTwoVariantsInPoint() {
    state.products = [{
      ...plainProduct(),
      id: "p9",
      name: LONG_NAME,
      quantityOnHand: undefined,
      variants: [
        { id: "v-oro", color: "Oro Rosa", quantityOnHand: 4, createdAt: NOW, updatedAt: NOW },
        { id: "v-plata", color: "Plata Vieja", quantityOnHand: 6, createdAt: NOW, updatedAt: NOW },
      ],
    } as Product];
    state.points = [
      { id: "store_olivia__mostrador", storeId: "store_olivia", name: "Mostrador centro", active: true, commissionRate: 0.2, createdAt: NOW, updatedAt: NOW },
    ];
    const entry = (id: string, variantId: string, variantColor: string, quantity: number): PointEntry => ({
      id, storeId: "store_olivia", pointId: "store_olivia__mostrador", productId: "p9",
      productName: LONG_NAME, variantId, variantColor, entryDate: "2026-11-01", quantity, consumedQty: 0,
      markedPriceCents: 10000, unitCostCents: 5000, createdAt: NOW, updatedAt: NOW,
    });
    state.pointEntries = [entry("pe-oro", "v-oro", "Oro Rosa", 10), entry("pe-plata", "v-plata", "Plata Vieja", 6)];
  }

  it("«Retirar»: dos variantes del mismo nombre largo se distinguen de un vistazo", () => {
    withTwoVariantsInPoint();
    mount();
    fireEvent.click(screen.getByText("Mostrador centro"));
    fireEvent.click(screen.getByRole("button", { name: "Retirar" }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getAllByText(LONG_NAME, { selector: "p" })).toHaveLength(2);
    expect(within(dialog).getByText("Oro Rosa")).toBeTruthy();
    expect(within(dialog).getByText("Plata Vieja")).toBeTruthy();
    // El nombre no se corta: sin truncate, con quiebre de línea.
    const nameP = within(dialog).getAllByText(LONG_NAME, { selector: "p" })[0];
    expect(nameP.className).not.toContain("truncate");
    expect(nameP.className).toContain("break-words");
    // «10 en el punto» comparte la línea de su variante.
    expect(within(dialog).getByText(/10 en el punto/)).toBeTruthy();
    expect(within(dialog).getByText(/6 en el punto/)).toBeTruthy();
  });

  it("la captura del corte muestra la variante completa y el nombre sin cortar", () => {
    withTwoVariantsInPoint();
    mount();
    fireEvent.click(screen.getByText("Mostrador centro"));
    fireEvent.click(screen.getByRole("button", { name: "Registrar corte" }));
    // La captura (el bloque con «Vendidas»), no el historial de la ficha.
    const capture = screen.getAllByLabelText("Vendidas")[0].closest('div[class*="ring-edge"]');
    expect(capture).toBeTruthy();
    expect(within(capture as HTMLElement).getAllByText(LONG_NAME, { selector: "p" })).toHaveLength(2);
    expect(within(capture as HTMLElement).getByText("Oro Rosa")).toBeTruthy();
    expect(within(capture as HTMLElement).getByText("Plata Vieja")).toBeTruthy();
    const nameP = within(capture as HTMLElement).getAllByText(LONG_NAME, { selector: "p" })[0];
    expect(nameP.className).not.toContain("truncate");
    expect(nameP.className).toContain("break-words");
  });
});

describe("#574 × #583 cruce: visita completa y corrección desde la ficha como vista propia", () => {
  const PUNTO = "store_olivia__mostrador";

  function entrada(id: string, extra: Partial<PointEntry> = {}): PointEntry {
    return {
      id,
      storeId: "store_olivia",
      pointId: PUNTO,
      productId: "p1",
      productName: "Perfume",
      quantity: 5,
      consumedQty: 0,
      markedPriceCents: 95000,
      unitCostCents: 40000,
      entryDate: "2026-11-20",
      createdAt: NOW,
      updatedAt: NOW,
      ...extra,
    } as PointEntry;
  }

  function withVisitaStock() {
    state.points = [
      { id: PUNTO, storeId: "store_olivia", name: "Mostrador centro", active: true, priceTierId: "t_retail", commissionRate: 0.2, createdAt: NOW, updatedAt: NOW },
      { id: "store_olivia__bodega", storeId: "store_olivia", name: "Bodega", active: true, createdAt: NOW, updatedAt: NOW },
    ];
    state.pointEntries = [
      entrada("pe-perfume"),
      entrada("pe-cartera", { productId: "p2", variantId: "v-cafe", productName: "Cartera", variantColor: "Café", quantity: 3, consumedQty: 1, markedPriceCents: 68000, unitCostCents: 30000 }),
    ];
    state.pointOperations = [];
  }

  it("visita corte → retiro → resurtido: cada operación devuelve a la misma ficha y el contexto sobrevive", async () => {
    withVisitaStock();
    mount();
    fireEvent.click(screen.getByText("Mostrador centro"));
    const enLaFicha = () => screen.getByRole("button", { name: "Volver a puntos" });
    expect(enLaFicha()).toBeInTheDocument();

    // 1. Corte: 2 perfumes vendidos (de 5 disponibles).
    fireEvent.click(screen.getByRole("button", { name: "Registrar corte" }));
    fireEvent.change(screen.getAllByLabelText("Vendidas")[0], { target: { value: "2" } });
    fireEvent.click(screen.getAllByRole("button", { name: "Registrar corte" }).slice(-1)[0]);
    await screen.findByText(/Corte registrado/i);
    expect(mocks.registerPointCut).toHaveBeenCalledTimes(1);
    expect(mocks.registerPointCut.mock.calls[0][0]).toMatchObject({
      storeId: "store_olivia",
      pointId: PUNTO,
      lines: [{ productId: "p1", markedPriceCents: 95000, soldQty: 2 }],
    });
    expect(enLaFicha()).toBeInTheDocument();

    // 2. Retiro: 1 cartera Café devuelta al almacén (quedan 2 de 3).
    fireEvent.click(screen.getByRole("button", { name: "Retirar" }));
    fireEvent.change(screen.getAllByLabelText("Piezas")[1], { target: { value: "1" } });
    fireEvent.click(screen.getByRole("button", { name: "Retirar piezas" }));
    await screen.findByText(/Retiro: 1 piezas/i);
    expect(mocks.withdrawFromPoint).toHaveBeenCalledWith(
      expect.objectContaining({ storeId: "store_olivia", pointId: PUNTO, lines: [{ productId: "p2", variantId: "v-cafe", qty: 1 }] })
    );
    expect(enLaFicha()).toBeInTheDocument();

    // 3. Resurtido: 2 perfumes desde el almacén al mismo punto.
    fireEvent.click(screen.getByRole("button", { name: "Surtir del almacén" }));
    fireEvent.change(screen.getByLabelText("Cantidad de Perfume Chanel Chance 100 ml"), { target: { value: "2" } });
    fireEvent.click(screen.getByRole("button", { name: "Agregar Perfume Chanel Chance 100 ml" }));
    fireEvent.click(screen.getByRole("button", { name: "Surtir piezas" }));
    await screen.findByText(/Surtido: 2 piezas/i);
    expect(mocks.stockPoint).toHaveBeenCalledWith(
      expect.objectContaining({ storeId: "store_olivia", pointId: PUNTO, lines: [{ productId: "p1", qty: 2, markedPriceCents: 95000 }] })
    );
    expect(enLaFicha()).toBeInTheDocument();

    // 4. El contexto de la ficha sobrevivió a las tres operaciones: el
    // historial sigue a la vista y la búsqueda sigue acotando por variante.
    expect(screen.getAllByText("Café").length).toBeGreaterThan(0);
    fireEvent.change(screen.getByPlaceholderText("Producto o variante…"), { target: { value: "Café" } });
    expect(screen.getAllByText("Café").length).toBeGreaterThan(0);
    expect(screen.queryByText(/^Perfume$/)).toBeNull();

    // 5. Volver: el listado reaparece con el segundo punto (control).
    fireEvent.click(enLaFicha());
    expect(await screen.findByText("Bodega")).toBeInTheDocument();
    expect(screen.getByText("Mostrador centro")).toBeInTheDocument();
  });

  it("corrección del último corte elegible desde la ficha nueva: la vista propia y su búsqueda sobreviven a corregir", async () => {
    const CORTE_VIEJO = {
      id: "corte_viejo", storeId: "store_olivia", pointId: PUNTO, kind: "corte" as const,
      status: "cobrado" as const, effectiveDate: "2026-11-25", commissionRate: 0.2, confirmedBy: "u1", confirmedAt: "2026-11-25T10:00:00.000Z",
      lines: [], writeOffs: [], saleAllocations: [], writeOffAllocations: [],
      totals: { grossSaleCents: 68000, commissionCents: 13600, netCents: 54400, soldCostCents: 30000, pendingCostUnits: 0, writeOffCostCents: 0, writeOffPendingUnits: 0, resultCents: 24400, remainingUnits: 10 },
    };
    const CORTE_ULTIMO = {
      ...CORTE_VIEJO, id: "corte_ultimo", status: "pendiente_de_cobro" as const, effectiveDate: "2026-11-26", confirmedAt: "2026-11-26T12:00:00.000Z",
      lines: [{ productId: "p2", variantId: "v-cafe", markedPriceCents: 68000, soldQty: 3 }],
      saleAllocations: [{ lineIndex: 0, allocations: [{ entryId: "pe-cafe", quantity: 3 }] }],
      totals: { ...CORTE_VIEJO.totals, grossSaleCents: 204000, commissionCents: 40800, netCents: 163200, soldCostCents: 90000, resultCents: 73200, remainingUnits: 8 },
    };
    state.points = [{ id: PUNTO, storeId: "store_olivia", name: "Mostrador centro", active: true, commissionRate: 0.2, createdAt: NOW, updatedAt: NOW }];
    state.pointEntries = [
      entrada("pe-cafe", { productId: "p2", variantId: "v-cafe", productName: "Cartera de piel", variantColor: "Café", quantity: 10, consumedQty: 3, markedPriceCents: 68000, unitCostCents: 30000 }),
      entrada("pe-negra", { productId: "p2", variantId: "v-negra", productName: "Cartera de piel", variantColor: "Negra", quantity: 4, consumedQty: 0, markedPriceCents: 68000, unitCostCents: 30000 }),
    ];
    state.pointOperations = [CORTE_VIEJO, CORTE_ULTIMO];
    mount();
    fireEvent.click(screen.getByText("Mostrador centro"));
    fireEvent.click(screen.getByRole("tab", { name: "Cortes" }));
    expect(screen.getByText("Cortes del punto")).toBeInTheDocument();
    // Elegibilidad compartida: sólo el ÚLTIMO corte sin movimiento posterior
    // ofrece corregirse; el cobrado anterior no.
    expect(screen.getAllByRole("button", { name: "Corregir corte" })).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Corregir corte" }));
    // La captura original se recupera sobre la disponibilidad restaurada (7 + 3).
    expect((screen.getAllByLabelText("Vendidas")[0] as HTMLInputElement).value).toBe("3");
    expect(screen.getByText(/10 disponibles/)).toBeTruthy();
    fireEvent.change(screen.getAllByLabelText("Vendidas")[0], { target: { value: "2" } });
    fireEvent.change(screen.getByLabelText("Motivo de la corrección"), { target: { value: "Eran 2, no 3" } });
    fireEvent.click(screen.getAllByRole("button", { name: "Corregir corte" }).slice(-1)[0]);
    await screen.findByText(/Corte corregido/i);
    expect(mocks.correctPointCut).toHaveBeenCalledTimes(1);
    expect(mocks.correctPointCut.mock.calls[0][0]).toMatchObject({
      storeId: "store_olivia",
      pointId: PUNTO,
      corteId: "corte_ultimo",
      lines: [{ productId: "p2", variantId: "v-cafe", markedPriceCents: 68000, soldQty: 2 }],
    });
    // El cruce con #574: tras corregir, la ficha sigue siendo la vista propia
    // y su búsqueda por variante sigue viva (nada regresó al listado solo).
    expect(screen.getByRole("button", { name: "Volver a puntos" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("tab", { name: "Inventario" }));
    fireEvent.change(screen.getByPlaceholderText("Producto o variante…"), { target: { value: "Negra" } });
    expect(screen.getAllByText("Negra").length).toBeGreaterThan(0);
    expect(screen.queryByText("Café")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Volver a puntos" }));
    expect(await screen.findByText("Mostrador centro")).toBeInTheDocument();
  });
});

it("separa el inventario, los cortes y los exhibidores en la ficha", () => {
  state.points = [{ id: "store_olivia__centro", storeId: "store_olivia", name: "Centro", active: true, createdAt: NOW, updatedAt: NOW }];
  mount();
  fireEvent.click(screen.getByText("Centro"));
  expect(screen.getByRole("tab", { name: "Inventario", selected: true })).toBeInTheDocument();
  expect(screen.getByText("Este punto todavía no tiene mercancía")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("tab", { name: "Cortes" }));
  expect(screen.getByText("Todavía no hay cortes")).toBeInTheDocument();
  expect(screen.queryByText("Este punto todavía no tiene mercancía")).toBeNull();
  fireEvent.click(screen.getByRole("tab", { name: "Exhibidores" }));
  expect(screen.getByText(/todavía no tiene exhibidores/i)).toBeInTheDocument();
  expect(screen.queryByText("Todavía no hay cortes")).toBeNull();
});

describe("#620 r2 — cortes navegables: orden por fecha efectiva, búsqueda y carga progresiva", () => {
  const POINT = { id: "store_olivia__mostrador", storeId: "store_olivia", name: "Mostrador centro", active: true, commissionRate: 0.2, createdAt: NOW, updatedAt: NOW };
  const corte = (id: string, effectiveDate: string, confirmedAt: string, over: Record<string, unknown> = {}) => ({
    id, storeId: "store_olivia", pointId: POINT.id, kind: "corte" as const, status: "pendiente_de_cobro" as const,
    effectiveDate, commissionRate: 0.2, confirmedBy: "u1", confirmedAt,
    lines: [{ productId: "p2", variantId: "v-cafe", markedPriceCents: 68000, soldQty: 1 }],
    writeOffs: [], saleAllocations: [], writeOffAllocations: [],
    totals: { grossSaleCents: 68000, commissionCents: 13600, netCents: 54400, soldCostCents: 30000, pendingCostUnits: 0, writeOffCostCents: 0, writeOffPendingUnits: 0, resultCents: 24400, remainingUnits: 9 },
    ...over,
  });

  function withCortes(ops: Array<ReturnType<typeof corte>>) {
    state.points = [POINT];
    state.pointEntries = [
      { id: "pe-cafe", storeId: "store_olivia", pointId: POINT.id, productId: "p2", variantId: "v-cafe", productName: "Cartera de piel", variantColor: "Café", entryDate: "2026-11-20", quantity: 30, consumedQty: 0, markedPriceCents: 68000, unitCostCents: 30000, createdAt: NOW, updatedAt: NOW } as never,
    ];
    state.pointOperations = ops as never;
  }
  function openCortes() {
    fireEvent.click(screen.getByText("Mostrador centro"));
    fireEvent.click(screen.getByRole("tab", { name: "Cortes" }));
  }

  it("la lista ordena por la fecha EFECTIVA que lee la operadora (la más reciente primero), no por la de confirmación", () => {
    // Confirmó PRIMERO el corte efectivo 20-sep y DESPUÉS el del 26-sep: la
    // operadora lee las fechas efectivas y lo reciente va arriba (repro de la
    // revisión: el orden por confirmación invertía lo que ella lee).
    withCortes([
      corte("c_20", "2026-09-20", "2026-09-20T10:00:00.000Z"),
      corte("c_26", "2026-09-26", "2026-09-26T10:00:00.000Z"),
    ]);
    mount();
    openCortes();
    const rows = screen.getAllByText(/neto/);
    const text = rows.map((row) => row.textContent ?? "").join("|");
    const at26 = text.indexOf("26");
    const at20 = text.indexOf("20 sep");
    expect(at26).toBeGreaterThanOrEqual(0);
    expect(at20).toBeGreaterThanOrEqual(0);
    expect(at26).toBeLessThan(at20);
  });

  it("búsqueda por pieza y filtro por estado llevan al corte sin recorrer la lista", () => {
    withCortes([
      corte("c_cartera", "2026-09-20", "2026-09-20T10:00:00.000Z"),
      { ...corte("c_perfume", "2026-09-21", "2026-09-21T10:00:00.000Z"), lines: [{ productId: "p1", variantId: "", markedPriceCents: 95000, soldQty: 1 }] },
      { ...corte("c_cobrado", "2026-09-22", "2026-09-22T10:00:00.000Z", { status: "cobrado" }) },
    ]);
    mount();
    openCortes();
    // Búsqueda por pieza.
    fireEvent.change(screen.getByLabelText(/Buscar/i), { target: { value: "perfume" } });
    expect(screen.getByText(/Perfume/)).toBeTruthy();
    expect(screen.queryByText(/Cartera de piel/)).toBeNull();
    fireEvent.change(screen.getByLabelText(/Buscar/i), { target: { value: "" } });
    // Filtro por estado: sólo pendientes de cobro (dos filas neto; el cobrado sale).
    fireEvent.change(screen.getByLabelText(/Estado del corte/i), { target: { value: "pendiente_de_cobro" } });
    expect(screen.getAllByText(/neto/).length).toBe(2);
    expect(screen.getAllByText(/por cobrar/i).length).toBe(2);
  });

  it("con decenas de cortes, carga progresiva: 20 filas y «Cargar más» trae el resto", () => {
    withCortes(
      Array.from({ length: 25 }, (_, i) => corte(`c_${String(i).padStart(2, "0")}`, `2026-09-${String(i + 1).padStart(2, "0")}`, `2026-09-${String(i + 1).padStart(2, "0")}T10:00:00.000Z`))
    );
    mount();
    openCortes();
    expect(screen.getAllByRole("button", { name: /Corregir corte/ }).length).toBeLessThanOrEqual(20);
    fireEvent.click(screen.getByRole("button", { name: /Cargar más/ }));
    expect(screen.getAllByText(/neto/).length).toBe(25);
  });

  it("distingue cortes repetidos por hora de registro sin exponer su ID interno", () => {
    withCortes([
      corte("corte_interno_a", "2026-09-29", "2026-09-29T16:42:10.000Z"),
      corte("corte_interno_b", "2026-09-29", "2026-09-29T17:18:35.000Z"),
    ]);
    mount();
    openCortes();
    expect(screen.getByText(/Corte · 11:18:35/)).toBeInTheDocument();
    expect(screen.getByText(/Corte · 10:42:10/)).toBeInTheDocument();
    expect(screen.queryByText(/corte_interno_/i)).toBeNull();
  });

  it("la anulación explica por nombre y variante qué piezas regresan", () => {
    withCortes([corte("corte_anular", "2026-09-29", "2026-09-29T17:18:35.000Z", {
      lines: [{ productId: "p2", variantId: "v-cafe", markedPriceCents: 68000, soldQty: 2 }],
      writeOffs: [{ productId: "p1", markedPriceCents: 95000, qty: 1, reason: "daño" }],
    })]);
    mount();
    openCortes();
    fireEvent.click(screen.getByRole("button", { name: "Anular corte" }));
    const dialog = screen.getByRole("dialog", { name: "Anular corte" });
    expect(within(dialog).getByText(/Piezas que regresan al punto/)).toBeInTheDocument();
    expect(within(dialog).getByText(/2 vendidas · Café · Cartera de piel/)).toBeInTheDocument();
    expect(within(dialog).getByText(/1 de baja · Perfume Chanel Chance 100 ml/)).toBeInTheDocument();
  });

  it("el diálogo de corrección da espacio a productos, motivo y confirmación", () => {
    withCortes([corte("corte_corregir", "2026-11-29", "2026-11-29T17:18:35.000Z")]);
    mount();
    openCortes();
    fireEvent.click(screen.getByRole("button", { name: "Corregir corte" }));
    const dialog = screen.getByRole("dialog", { name: "Corregir corte" });
    expect(within(dialog).getByRole("textbox", { name: /Vendidas · Cartera de piel/ })).toBeInTheDocument();
    expect(within(dialog).getByLabelText("Motivo de la corrección")).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Corregir corte" })).toBeInTheDocument();
  });
});

describe("#611 r2 (dictamen UX): un nombre de sólo caracteres invisibles explica cómo continuar", () => {
  it("crear: pega caracteres invisibles → el botón sigue deshabilitado CON orientación visible; texto visible lo habilita", async () => {
    state.points = [{ id: "store_olivia__mostrador", storeId: "store_olivia", name: "Mostrador centro",
      active: true, commissionRate: 0.2, createdAt: NOW, updatedAt: NOW }];
    mount();
    fireEvent.click(screen.getByText("Mostrador centro"));
    fireEvent.click(screen.getByRole("button", { name: "+ Nuevo punto" }));
    const campo = screen.getByLabelText("Nombre del punto");
    // Pegar un nombre compuesto sólo de caracteres invisibles (ZWSP, ZWNJ, NBSP).
    fireEvent.change(campo, { target: { value: "\u200b\u200d\u00a0\u200c" } });
    expect(screen.getByRole("button", { name: "Crear punto" })).toBeDisabled();
    expect(screen.getByText(/caracteres que no se ven/i)).toBeInTheDocument();
    // Un caracter invisible ENTRE letras visibles es un nombre válido.
    fireEvent.change(campo, { target: { value: "Vitrina\u200bnorte" } });
    expect(screen.queryByText(/caracteres que no se ven/i)).toBeNull();
    expect(screen.getByRole("button", { name: "Crear punto" })).toBeEnabled();
  });

  it("renombrar: mismo contrato de orientación en «Editar punto»", async () => {
    state.points = [{ id: "store_olivia__mostrador", storeId: "store_olivia", name: "Mostrador centro",
      active: true, commissionRate: 0.2, createdAt: NOW, updatedAt: NOW }];
    mount();
    fireEvent.click(screen.getByText("Mostrador centro"));
    fireEvent.click(screen.getByRole("button", { name: "Editar punto" }));
    // El hint estático del editor vive dentro del <label>: consulta por regex.
    const campo = screen.getByLabelText(/Nombre del punto/);
    fireEvent.change(campo, { target: { value: "\u2060\u200b\u00a0" } });
    expect(screen.getByRole("button", { name: "Guardar" })).toBeDisabled();
    expect(screen.getByText(/caracteres que no se ven/i)).toBeInTheDocument();
    fireEvent.change(campo, { target: { value: "Mostrador principal" } });
    expect(screen.queryByText(/caracteres que no se ven/i)).toBeNull();
    expect(screen.getByRole("button", { name: "Guardar" })).toBeEnabled();
  });
});

describe("#611 r2 endurecimiento (adversarial): puntos ciegos Unicode y convivencia de mensajes", () => {
  it("braille/vs-supplement/mongolés/khmer invisibles también cuentan como nombre vacío", async () => {
    state.points = [{ id: "store_olivia__mostrador", storeId: "store_olivia", name: "Mostrador centro",
      active: true, commissionRate: 0.2, createdAt: NOW, updatedAt: NOW }];
    mount();
    fireEvent.click(screen.getByText("Mostrador centro"));
    fireEvent.click(screen.getByRole("button", { name: "+ Nuevo punto" }));
    const campo = screen.getByLabelText("Nombre del punto");
    for (const invisible of ["\u2800", "\u034F", "\u180B", "\u17B4", "\u{E0100}"]) {
      fireEvent.change(campo, { target: { value: invisible } });
      expect(screen.getByRole("button", { name: "Crear punto" })).toBeDisabled();
      expect(screen.getByText(/caracteres que no se ven/i)).toBeInTheDocument();
    }
    // Volver a vacío retira la orientación.
    fireEvent.change(campo, { target: { value: "" } });
    expect(screen.queryByText(/caracteres que no se ven/i)).toBeNull();
  });

  it("sólo espacios ordinarios también orienta (mismo contrato que los invisibles exóticos)", async () => {
    state.points = [{ id: "store_olivia__mostrador", storeId: "store_olivia", name: "Mostrador centro",
      active: true, commissionRate: 0.2, createdAt: NOW, updatedAt: NOW }];
    mount();
    fireEvent.click(screen.getByText("Mostrador centro"));
    fireEvent.click(screen.getByRole("button", { name: "+ Nuevo punto" }));
    fireEvent.change(screen.getByLabelText("Nombre del punto"), { target: { value: "   " } });
    expect(screen.getByRole("button", { name: "Crear punto" })).toBeDisabled();
    expect(screen.getByText(/caracteres que no se ven/i)).toBeInTheDocument();
  });
});
