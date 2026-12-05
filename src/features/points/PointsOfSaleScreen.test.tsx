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
import { PointCommissionRefusal } from "../../app/firebase/firestoreData";
import { PointsOfSaleScreen } from "./PointsOfSaleScreen";
import { ToastProvider } from "../../design-system";
import { fixtureState } from "../../lib/testFixtures";
import { planCorte } from "../../lib/pointOfSale";
import type { Order, PointEntry, PointOperation, Product, Store } from "../../types";

const mocks = vi.hoisted(() => ({
  state: null as ReturnType<typeof fixtureState> | null,
  authUser: null as { uid: string } | null,
  savePoint: vi.fn(),
  renamePoint: vi.fn(),
  convertOrderToFirstSurtido: vi.fn(),
  registerPointCut: vi.fn(),
  managePointOperationIntent: vi.fn(),
  registerPointCutPayment: vi.fn(),
  correctPointCut: vi.fn(),
  stockPoint: vi.fn(),
  withdrawFromPoint: vi.fn(),
  annulPointCut: vi.fn(),
  deliverPointExhibitors: vi.fn(),
  confirmExhibitorCost: vi.fn(),
  withdrawPointExhibitors: vi.fn(),
  closes: [] as Array<{ period: string }>,
  updatePointCommission: vi.fn(),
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
      authUser: mocks.authUser,
      activeStore: mocks.state?.stores.find((s) => s.id === mocks.state?.activeStoreId) ?? null,
      savePoint: mocks.savePoint,
      renamePoint: mocks.renamePoint,
      updatePointCommission: mocks.updatePointCommission,
      convertOrderToFirstSurtido: mocks.convertOrderToFirstSurtido,
      registerPointCut: mocks.registerPointCut,
      managePointOperationIntent: mocks.managePointOperationIntent,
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
  mocks.authUser = null;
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
  mocks.managePointOperationIntent.mockReset();
  mocks.managePointOperationIntent.mockImplementation(async (input: { action: string }) =>
    input.action === "load" ? { intent: null } : input.action === "save" ? { saved: true } : { cleared: true });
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
  mocks.updatePointCommission.mockReset();
  mocks.updatePointCommission.mockResolvedValue(undefined);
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
    expect(screen.queryByText(/3 de 5/)).toBeNull();
    expect(screen.getAllByText("3").length).toBeGreaterThan(0);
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
    fireEvent.click(screen.getByLabelText("Seleccionar Reloj Citizen"));
    fireEvent.change(screen.getAllByLabelText("Piezas de Reloj Citizen")[0], { target: { value: "5" } });
    fireEvent.click(screen.getAllByRole("button", { name: "Detalles" })[0]);
    fireEvent.change(screen.getAllByLabelText("Piezas de baja")[0], { target: { value: "1" } });
    fireEvent.change(screen.getAllByLabelText("Motivo de la baja")[0], { target: { value: "Pieza perdida" } });
    fireEvent.click(screen.getByRole("button", { name: "Registrar corte" }));
    // Resumen vivo con las cifras de la issue.
    expect(screen.getByText("Venta bruta").closest("div")?.textContent).toContain("500");
    expect(screen.getByText(/Neto para Olivia/).closest("div")?.textContent).toContain("400");
    expect(screen.getByText(/Resultado después de bajas/).closest("div")?.textContent).toContain("100");
    expect(screen.getByText(/Quedan 4 piezas/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Confirmar corte" }));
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
    fireEvent.click(screen.getByLabelText("Seleccionar Reloj Citizen"));
    fireEvent.change(screen.getAllByLabelText("Piezas de Reloj Citizen")[0], { target: { value: "11" } });
    expect(screen.getByRole("alert")).toBeTruthy();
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

describe("#608 salir de la ficha protege la selección de inventario", () => {
  const pointId = "store_olivia__mostrador";
  const pointName = "Mostrador centro";
  const productName = "Reloj Citizen";
  const issueEntry: PointEntry = {
    id: "pe1", storeId: "store_olivia", pointId, productId: "p1", productName,
    entryDate: "2026-11-01", quantity: 10, consumedQty: 0,
    markedPriceCents: 10000, unitCostCents: 5000, createdAt: NOW, updatedAt: NOW,
  };

  function withStockedPoint() {
    state.points = [{ id: pointId, storeId: "store_olivia", name: pointName, active: true, commissionRate: 0.2, createdAt: NOW, updatedAt: NOW }];
    state.pointEntries = [issueEntry];
  }

  function openSelection() {
    fireEvent.click(screen.getByText(pointName));
    fireEvent.click(screen.getByRole("checkbox", { name: `Seleccionar ${productName}` }));
    fireEvent.change(screen.getAllByLabelText(`Piezas de ${productName}`)[0], { target: { value: "3" } });
  }

  it("«Volver a puntos» pide decidir; quedarse conserva la selección y descartar sale", async () => {
    withStockedPoint();
    mount();
    openSelection();
    fireEvent.click(screen.getByRole("button", { name: "Volver a puntos" }));
    const guard = screen.getByRole("dialog", { name: "¿Descartar la captura del corte?" });
    expect(within(guard).getByText(/esa captura se pierde/i)).toBeInTheDocument();
    fireEvent.click(within(guard).getByRole("button", { name: "Seguir capturando" }));
    expect(screen.getByRole("checkbox", { name: `Seleccionar ${productName}` })).toBeChecked();
    expect(screen.getAllByLabelText(`Piezas de ${productName}`)[0]).toHaveValue("3");

    fireEvent.click(screen.getByRole("button", { name: "Volver a puntos" }));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Descartar y salir" }));
    expect(await screen.findByLabelText("Buscar puntos")).toBeInTheDocument();
  });

  it("la navegación y el retroceso del navegador también protegen la selección", async () => {
    withStockedPoint();
    mount();
    openSelection();
    act(() => { navigate("/inicio"); });
    let guard = await screen.findByRole("dialog", { name: "¿Descartar la captura del corte?" });
    fireEvent.click(within(guard).getByRole("button", { name: "Seguir capturando" }));
    expect(screen.getAllByLabelText(`Piezas de ${productName}`)[0]).toHaveValue("3");

    await act(async () => { window.history.back(); });
    guard = await screen.findByRole("dialog", { name: "¿Descartar la captura del corte?" });
    fireEvent.click(within(guard).getByRole("button", { name: "Descartar y salir" }));
    await waitFor(() => expect(screen.queryByLabelText(`Piezas de ${productName}`)).toBeNull());
    expect(screen.queryByRole("dialog", { name: "¿Descartar la captura del corte?" })).toBeNull();
  });

  it("sin selección, volver a puntos no muestra una confirmación", async () => {
    withStockedPoint();
    mount();
    fireEvent.click(screen.getByText(pointName));
    fireEvent.click(screen.getByRole("button", { name: "Volver a puntos" }));
    expect(await screen.findByLabelText("Buscar puntos")).toBeInTheDocument();
    expect(screen.queryByRole("dialog", { name: "¿Descartar la captura del corte?" })).toBeNull();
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
    fireEvent.click(screen.getByLabelText("Seleccionar Cartera · Café"));
    fireEvent.change(screen.getAllByLabelText("Piezas de Cartera · Café")[0], { target: { value: "1" } });
    fireEvent.click(screen.getByRole("button", { name: "Retirar al almacén" }));
    // Filas por dimensión con sus existencias en el punto.
    fireEvent.click(screen.getByRole("button", { name: "Confirmar retiro" }));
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
    fireEvent.click(screen.getByLabelText("Seleccionar Reloj Citizen"));
    fireEvent.change(screen.getAllByLabelText("Piezas de Reloj Citizen")[0], { target: { value: "5" } });
    fireEvent.click(screen.getByRole("button", { name: "Registrar corte" }));
    mocks.registerPointCut.mockRejectedValueOnce(new Error("Network request failed"));
    fireEvent.click(screen.getByRole("button", { name: "Confirmar corte" }));
    await screen.findByText(/Network request failed/i);
    fireEvent.click(screen.getByRole("button", { name: "Confirmar corte" }));
    await screen.findByText(/Corte registrado/i);
    expect(mocks.registerPointCut).toHaveBeenCalledTimes(2);
    const [first, second] = mocks.registerPointCut.mock.calls;
    expect(first[0].intentId).toBeTruthy();
    expect(second[0].intentId).toBe(first[0].intentId);
    // un corte NUEVO (captura reabierta) recibe su propia intención
    fireEvent.click(screen.getByLabelText("Seleccionar Reloj Citizen"));
    fireEvent.change(screen.getAllByLabelText("Piezas de Reloj Citizen")[0], { target: { value: "1" } });
    fireEvent.click(screen.getByRole("button", { name: "Registrar corte" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirmar corte" }));
    await screen.findByText(/Corte registrado.*2|Quedan/i);
    const third = mocks.registerPointCut.mock.calls[2];
    expect(third[0].intentId).not.toBe(first[0].intentId);
  });

  it("corte: una captura editada no reutiliza el intentId de una respuesta perdida y se conserva", async () => {
    withPoint();
    mount();
    fireEvent.click(screen.getByText("Mostrador centro"));
    fireEvent.click(screen.getByLabelText("Seleccionar Reloj Citizen"));
    fireEvent.change(screen.getAllByLabelText("Piezas de Reloj Citizen")[0], { target: { value: "1" } });
    mocks.registerPointCut.mockRejectedValueOnce(new Error("Network request failed"));
    mocks.registerPointCut.mockResolvedValueOnce({
      registered: false,
      intentMismatch: true,
      existingOperation: { id: "corte_guardado", units: 1 },
    });

    fireEvent.click(screen.getByRole("button", { name: "Registrar corte" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirmar corte" }));
    await screen.findByText(/Network request failed/i);
    fireEvent.click(screen.getByRole("button", { name: "Volver a selección" }));

    const quantity = screen.getAllByLabelText("Piezas de Reloj Citizen")[0] as HTMLInputElement;
    fireEvent.change(quantity, { target: { value: "2" } });
    fireEvent.click(screen.getByRole("button", { name: "Registrar corte" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirmar corte" }));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/corte_guardado ya se registró con 1 pieza.*captura actual no se aplicó/i);
    expect(mocks.registerPointCut).toHaveBeenCalledTimes(2);
    const [first, second] = mocks.registerPointCut.mock.calls;
    expect(second[0].intentId).toBe(first[0].intentId);
    expect(second[0].lines).toMatchObject([{ soldQty: 2 }]);
    expect(alert.textContent).toMatch(/corte_guardado|1 pieza/i);
    expect(screen.getByRole("button", { name: "Iniciar otro corte" })).toBeEnabled();
    expect(quantity.value).toBe("2");
    expect(screen.getByLabelText("Seleccionar Reloj Citizen")).toBeChecked();

    fireEvent.click(screen.getByRole("button", { name: "Iniciar otro corte" }));
    expect(screen.getByText(/corte_guardado ya registró 1 pieza\. La captura editada no se aplicó;.*operación adicional/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Confirmar corte" }));
    await screen.findByText(/Corte registrado/i);
    expect(mocks.registerPointCut).toHaveBeenCalledTimes(3);
    expect(mocks.registerPointCut.mock.calls[2][0].intentId).not.toBe(first[0].intentId);
    expect(mocks.registerPointCut.mock.calls[2][0].lines).toMatchObject([{ soldQty: 2 }]);
    expect(screen.getByLabelText("Seleccionar Reloj Citizen")).not.toBeChecked();
  });

  it("retiro: una captura editada no reutiliza el intentId de una respuesta perdida y se conserva", async () => {
    withPoint();
    mount();
    fireEvent.click(screen.getByText("Mostrador centro"));
    fireEvent.click(screen.getByLabelText("Seleccionar Reloj Citizen"));
    fireEvent.change(screen.getAllByLabelText("Piezas de Reloj Citizen")[0], { target: { value: "1" } });
    mocks.withdrawFromPoint.mockRejectedValueOnce(new Error("Network request failed"));
    mocks.withdrawFromPoint.mockResolvedValueOnce({
      withdrawn: false,
      intentMismatch: true,
      existingOperation: { id: "retiro_guardado", units: 1 },
    });

    fireEvent.click(screen.getByRole("button", { name: "Retirar al almacén" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirmar retiro" }));
    await screen.findByText(/Network request failed/i);
    fireEvent.click(screen.getByRole("button", { name: "Volver a selección" }));

    const quantity = screen.getAllByLabelText("Piezas de Reloj Citizen")[0] as HTMLInputElement;
    fireEvent.change(quantity, { target: { value: "2" } });
    fireEvent.click(screen.getByRole("button", { name: "Retirar al almacén" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirmar retiro" }));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/retiro_guardado ya se registró con 1 pieza.*captura actual no se aplicó/i);
    expect(mocks.withdrawFromPoint).toHaveBeenCalledTimes(2);
    const [first, second] = mocks.withdrawFromPoint.mock.calls;
    expect(second[0].intentId).toBe(first[0].intentId);
    expect(second[0].lines).toMatchObject([{ qty: 2 }]);
    expect(alert.textContent).toMatch(/retiro_guardado|1 pieza/i);
    expect(screen.getByRole("button", { name: "Iniciar otro retiro" })).toBeEnabled();
    expect(quantity.value).toBe("2");
    expect(screen.getByLabelText("Seleccionar Reloj Citizen")).toBeChecked();

    fireEvent.click(screen.getByRole("button", { name: "Iniciar otro retiro" }));
    expect(screen.getByText(/retiro_guardado ya registró 1 pieza\. La captura editada no se aplicó;.*operación adicional/i)).toBeInTheDocument();
    mocks.withdrawFromPoint.mockResolvedValueOnce({ withdrawn: true, units: 2 });
    fireEvent.click(screen.getByRole("button", { name: "Confirmar retiro" }));
    await screen.findByText(/Retiro: 2 piezas/i);
    expect(mocks.withdrawFromPoint).toHaveBeenCalledTimes(3);
    expect(mocks.withdrawFromPoint.mock.calls[2][0].intentId).not.toBe(first[0].intentId);
    expect(mocks.withdrawFromPoint.mock.calls[2][0].lines).toMatchObject([{ qty: 2 }]);
    expect(screen.getByLabelText("Seleccionar Reloj Citizen")).not.toBeChecked();
  });

  it.each(["corte", "retiro"] as const)("%s: una captura con conflicto sigue visible si el inventario retira la selección", async (kind) => {
    withPoint();
    state.pointEntries.push({
      ...ISSUE_ENTRY,
      id: "pe-cartera",
      productId: "p2",
      productName: "Cartera",
      variantId: "v-cafe",
      variantColor: "Café",
      quantity: 3,
      markedPriceCents: 68000,
    });
    const isCut = kind === "corte";
    const operation = isCut ? mocks.registerPointCut : mocks.withdrawFromPoint;
    const previousId = isCut ? "corte_guardado" : "retiro_guardado";
    operation.mockRejectedValueOnce(new Error("Network request failed"));
    operation.mockResolvedValueOnce(isCut
      ? { registered: false, intentMismatch: true, existingOperation: { id: previousId, units: 1 } }
      : { withdrawn: false, intentMismatch: true, existingOperation: { id: previousId, units: 1 } });

    const view = mount();
    fireEvent.click(screen.getByText("Mostrador centro"));
    fireEvent.click(screen.getByLabelText("Seleccionar Reloj Citizen"));
    fireEvent.change(screen.getAllByLabelText("Piezas de Reloj Citizen")[0], { target: { value: "1" } });
    fireEvent.click(screen.getByRole("button", { name: isCut ? "Registrar corte" : "Retirar al almacén" }));
    fireEvent.click(screen.getByRole("button", { name: isCut ? "Confirmar corte" : "Confirmar retiro" }));
    await screen.findByText(/Network request failed/i);
    fireEvent.click(screen.getByRole("button", { name: "Volver a selección" }));

    fireEvent.change(screen.getAllByLabelText("Piezas de Reloj Citizen")[0], { target: { value: "2" } });
    fireEvent.click(screen.getByRole("button", { name: isCut ? "Registrar corte" : "Retirar al almacén" }));
    fireEvent.click(screen.getByRole("button", { name: isCut ? "Confirmar corte" : "Confirmar retiro" }));
    await screen.findByRole("alert");
    fireEvent.click(screen.getByRole("button", { name: "Volver a selección" }));

    state.pointEntries[0] = { ...ISSUE_ENTRY, consumedQty: ISSUE_ENTRY.quantity };
    state.pointEntries = [...state.pointEntries];
    view.rerender(
      <ToastProvider>
        <RoutedPoints />
      </ToastProvider>
    );
    expect(await screen.findByText(new RegExp(`${previousId} ya se registró; la captura nueva no se aplicó`))).toBeInTheDocument();

    fireEvent.click(screen.getByLabelText("Seleccionar Cartera · Café"));
    fireEvent.click(screen.getByRole("button", { name: isCut ? "Registrar corte" : "Retirar al almacén" }));
    const confirm = screen.getByRole("button", { name: isCut ? "Confirmar corte" : "Confirmar retiro" });
    expect(confirm).toBeDisabled();
    expect(operation).toHaveBeenCalledTimes(2);

    fireEvent.click(screen.getByRole("button", { name: isCut ? "Iniciar otro corte" : "Iniciar otro retiro" }));
    expect(confirm).toBeEnabled();
    fireEvent.click(confirm);
    await screen.findByText(isCut ? /Corte registrado/i : /Retiro: 1 piezas/i);
    expect(operation).toHaveBeenCalledTimes(3);
    expect(operation.mock.calls[2][0].intentId).not.toBe(operation.mock.calls[0][0].intentId);
  });

  it.each([
    ["corte", "cancelar el diálogo", () => {
      fireEvent.click(screen.getByRole("button", { name: "Cancelar operación" }));
    }],
    ["corte", "limpiar la selección", () => {
      fireEvent.click(screen.getByRole("button", { name: "Volver a selección" }));
      fireEvent.click(screen.getByRole("button", { name: "Limpiar" }));
    }],
    ["retiro", "cancelar el diálogo", () => {
      fireEvent.click(screen.getByRole("button", { name: "Cancelar operación" }));
    }],
    ["retiro", "limpiar la selección", () => {
      fireEvent.click(screen.getByRole("button", { name: "Volver a selección" }));
      fireEvent.click(screen.getByRole("button", { name: "Limpiar" }));
    }],
  ])("%s: %s no borra la intención de un resultado desconocido", async (kind, _label, discard) => {
    withPoint();
    mount();
    fireEvent.click(screen.getByText("Mostrador centro"));
    fireEvent.click(screen.getByLabelText("Seleccionar Reloj Citizen"));
    fireEvent.change(screen.getAllByLabelText("Piezas de Reloj Citizen")[0], { target: { value: "2" } });
    const operation = kind === "corte" ? mocks.registerPointCut : mocks.withdrawFromPoint;
    operation.mockRejectedValueOnce(new Error("Network request failed"));
    fireEvent.click(screen.getByRole("button", { name: kind === "corte" ? "Registrar corte" : "Retirar al almacén" }));
    fireEvent.click(screen.getByRole("button", { name: kind === "corte" ? "Confirmar corte" : "Confirmar retiro" }));
    await screen.findByText(/Network request failed/i);

    discard();

    // Lo descartado sigue a la vista: su resultado sigue sin saberse.
    expect(await screen.findByText(new RegExp(`No llegó la respuesta del último ${kind}`, "i"))).toBeInTheDocument();
    // La captura siguiente viaja bajo la MISMA intención: si la primera llegó
    // a registrarse, el servidor responde sobre ella; nunca escribe dos veces.
    fireEvent.click(screen.getByLabelText("Seleccionar Reloj Citizen"));
    fireEvent.change(screen.getAllByLabelText("Piezas de Reloj Citizen")[0], { target: { value: "1" } });
    fireEvent.click(screen.getByRole("button", { name: kind === "corte" ? "Registrar corte" : "Retirar al almacén" }));
    fireEvent.click(screen.getByRole("button", { name: kind === "corte" ? "Confirmar corte" : "Confirmar retiro" }));
    await screen.findByText(kind === "corte" ? /Corte registrado/i : /Retiro: 1 piezas/i);
    expect(operation).toHaveBeenCalledTimes(2);
    const [first, second] = operation.mock.calls;
    expect(first[0].intentId).toBeTruthy();
    expect(second[0].intentId).toBe(first[0].intentId);
  });

  it("corte: cambiar de punto y volver conserva la intención pendiente", async () => {
    withPoint();
    state.points.push({
      id: "store_olivia__vitrina", storeId: "store_olivia", name: "Vitrina", active: true,
      commissionRate: 0.2, createdAt: NOW, updatedAt: NOW,
    });
    mount();
    fireEvent.click(screen.getByText("Mostrador centro"));
    fireEvent.click(screen.getByLabelText("Seleccionar Reloj Citizen"));
    fireEvent.change(screen.getAllByLabelText("Piezas de Reloj Citizen")[0], { target: { value: "2" } });
    mocks.registerPointCut.mockRejectedValueOnce(new Error("Network request failed"));
    fireEvent.click(screen.getByRole("button", { name: "Registrar corte" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirmar corte" }));
    await screen.findByText(/Network request failed/i);
    fireEvent.click(screen.getByRole("button", { name: "Volver a selección" }));
    fireEvent.click(screen.getByRole("button", { name: "Volver a puntos" }));
    fireEvent.click(within(screen.getByRole("dialog", { name: "¿Descartar la captura del corte?" })).getByRole("button", { name: "Descartar y salir" }));
    await screen.findByLabelText("Buscar puntos");

    // Otro punto mientras tanto: la intención del primero se aparca, no se borra.
    fireEvent.click(screen.getByText("Vitrina"));
    fireEvent.click(screen.getByRole("button", { name: "Volver a puntos" }));
    await screen.findByLabelText("Buscar puntos");
    fireEvent.click(screen.getByText("Mostrador centro"));
    expect(await screen.findByText(/No llegó la respuesta del último corte/i)).toBeInTheDocument();

    // Al volver al punto, revisar recupera la captura original aunque la ficha
    // haya limpiado el estado de selección al salir.
    fireEvent.click(screen.getByRole("button", { name: "Revisar ese corte" }));
    const revisado = screen.getByRole("dialog", { name: "Registrar corte" });
    expect(within(revisado).getByText("2 × $100.00")).toBeInTheDocument();
    expect(within(revisado).getByRole("button", { name: "Confirmar corte" })).toBeEnabled();
    mocks.registerPointCut.mockResolvedValueOnce({ registered: false, alreadyRegistered: true, totals: { netCents: 15000 } });
    fireEvent.click(within(revisado).getByRole("button", { name: "Confirmar corte" }));
    await screen.findByText(/ya estaba registrado/i);
    expect(mocks.registerPointCut.mock.calls[1][0].intentId).toBe(mocks.registerPointCut.mock.calls[0][0].intentId);

    fireEvent.click(screen.getByLabelText("Seleccionar Reloj Citizen"));
    fireEvent.change(screen.getAllByLabelText("Piezas de Reloj Citizen")[0], { target: { value: "1" } });
    fireEvent.click(screen.getByRole("button", { name: "Registrar corte" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirmar corte" }));
    await screen.findByText(/Corte registrado/i);
    const [first, second] = mocks.registerPointCut.mock.calls;
    expect(second[0].intentId).toBe(first[0].intentId);

    // A confirmed outcome retires the parked retry. Reopening the point must
    // not revive it as if a response were still missing.
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "¿Descartar la captura del corte?" })).not.toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "Volver a puntos" }));
    await screen.findByLabelText("Buscar puntos");
    fireEvent.click(screen.getByText("Vitrina"));
    fireEvent.click(screen.getByRole("button", { name: "Volver a puntos" }));
    await screen.findByLabelText("Buscar puntos");
    fireEvent.click(screen.getByText("Mostrador centro"));
    expect(screen.queryByText(/No llegó la respuesta del último corte/i)).not.toBeInTheDocument();
    fireEvent.click(screen.getByLabelText("Seleccionar Reloj Citizen"));
    fireEvent.change(screen.getAllByLabelText("Piezas de Reloj Citizen")[0], { target: { value: "1" } });
    fireEvent.click(screen.getByRole("button", { name: "Registrar corte" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirmar corte" }));
    await screen.findByText(/Corte registrado/i);
    expect(mocks.registerPointCut.mock.calls[2][0].intentId).not.toBe(first[0].intentId);
  });

  it("retiro: 250 variedades de una pieza exceden el presupuesto de escrituras y se explica antes de confirmar", async () => {
    withPoint();
    state.pointEntries = Array.from({ length: 250 }, (_, i) => ({
      ...ISSUE_ENTRY, id: `pe${i}`, productId: `p${i}`, productName: `Pieza ${i}`,
    }));
    mount();
    fireEvent.click(screen.getByText("Mostrador centro"));
    fireEvent.click(screen.getByLabelText("Seleccionar todas las filas visibles"));
    fireEvent.click(screen.getByRole("button", { name: "Retirar al almacén" }));
    // 250 productos + 250 entradas + la operación = 501 escrituras: Firestore
    // sólo admite 500 por transacción. La operación no puede completarse.
    expect(screen.getByRole("button", { name: "Confirmar retiro" })).toBeDisabled();
    expect(screen.getByText(/Retíralo en partes más pequeñas/i)).toBeInTheDocument();
    expect(mocks.withdrawFromPoint).not.toHaveBeenCalled();
  });

  it("retiro: 240 variedades de una pieza sí caben en el presupuesto de escrituras", async () => {
    withPoint();
    state.pointEntries = Array.from({ length: 240 }, (_, i) => ({
      ...ISSUE_ENTRY, id: `pe${i}`, productId: `p${i}`, productName: `Pieza ${i}`,
    }));
    mount();
    fireEvent.click(screen.getByText("Mostrador centro"));
    fireEvent.click(screen.getByLabelText("Seleccionar todas las filas visibles"));
    fireEvent.click(screen.getByRole("button", { name: "Retirar al almacén" }));
    expect(screen.getByRole("button", { name: "Confirmar retiro" })).toBeEnabled();
  });

  it("corte: 497 entregas de una misma variedad exceden el presupuesto de escrituras", async () => {
    withPoint();
    state.pointEntries = Array.from({ length: 497 }, (_, i) => ({ ...ISSUE_ENTRY, id: `lot${i}`, quantity: 1 }));
    mount();
    fireEvent.click(screen.getByText("Mostrador centro"));
    fireEvent.click(screen.getByLabelText("Seleccionar Reloj Citizen"));
    fireEvent.change(screen.getAllByLabelText("Piezas de Reloj Citizen")[0], { target: { value: "497" } });
    fireEvent.click(screen.getByRole("button", { name: "Registrar corte" }));
    expect(screen.getByRole("button", { name: "Confirmar corte" })).toBeDisabled();
    expect(screen.getByText(/Regístralo en partes más pequeñas/i)).toBeInTheDocument();
    expect(mocks.registerPointCut).not.toHaveBeenCalled();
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
    fireEvent.click(screen.getByLabelText("Seleccionar Perfume"));
    fireEvent.change(screen.getAllByLabelText("Piezas de Perfume")[0], { target: { value: "2" } });
    fireEvent.click(screen.getByRole("button", { name: "Retirar al almacén" }));
    mocks.withdrawFromPoint.mockRejectedValueOnce(new Error("Network request failed"));
    fireEvent.click(screen.getByRole("button", { name: "Confirmar retiro" }));
    await screen.findByText(/Network request failed/i);
    fireEvent.click(screen.getByRole("button", { name: "Confirmar retiro" }));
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

  it("explica el neto histórico desde las líneas y los importes guardados", () => {
    withCorteOf3();
    mount();
    fireEvent.click(screen.getByText("Mostrador centro"));
    fireEvent.click(screen.getByRole("tab", { name: "Cortes" }));
    fireEvent.click(screen.getByRole("button", { name: "Ver detalle del corte" }));
    const detail = screen.getByRole("dialog", { name: "Detalle del corte" });
    expect(within(detail).getByText(/Cartera de piel · Café/)).toBeTruthy();
    expect(within(detail).getByText(/Venta bruta/)).toBeTruthy();
    expect(within(detail).getByText(/Neto para Olivia/)).toBeTruthy();
    expect(within(detail).getAllByText("$1,632.00").length).toBeGreaterThan(0);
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
    mocks.closes = [{ period: "2026-11" }];
    const cobrado = mount();
    fireEvent.click(screen.getByText("Mostrador centro"));
    fireEvent.click(screen.getByRole("tab", { name: "Cortes" }));
    expect(screen.getByText("cobrado")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Corregir corte" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Registrar cobro" })).toBeNull();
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

  it("permite editar la comisión guardada y acepta cero en una corrección", async () => {
    withCorteOf3();
    mount();
    fireEvent.click(screen.getByText("Mostrador centro"));
    fireEvent.click(screen.getByRole("tab", { name: "Cortes" }));
    fireEvent.click(screen.getByRole("button", { name: "Corregir corte" }));
    const input = screen.getByLabelText("Comisión del corte (%)");
    expect(input).toHaveValue("20");
    fireEvent.change(input, { target: { value: "0" } });
    expect(screen.getByText(/Corregido: 3 piezas.*neto \$2,040/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Motivo de la corrección"), { target: { value: "Comisión acordada" } });
    fireEvent.change(screen.getByLabelText("Observaciones de la corrección"), { target: { value: "Se revisó el exhibidor" } });
    fireEvent.click(screen.getAllByRole("button", { name: "Corregir corte" }).slice(-1)[0]);
    await screen.findByText(/Corte corregido/i);
    expect(mocks.correctPointCut).toHaveBeenCalledWith(expect.objectContaining({
      commissionRate: 0, commissionRateDecimal: "0.00", observations: "Se revisó el exhibidor",
    }));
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

  it("corte cobrado: no se corrige ni se cobra de nuevo y no se repite la explicación; un punto sin cortes no muestra la sección", () => {
    withCorteOf3();
    state.pointOperations = [{ ...CORTE_3P, status: "cobrado" as const }];
    mount();
    fireEvent.click(screen.getByText("Mostrador centro"));
    fireEvent.click(screen.getByRole("tab", { name: "Cortes" }));
    expect(screen.queryByRole("button", { name: "Corregir corte" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Anular corte" })).toBeNull();
    // #599 UX-01: the state chip already says «cobrado»; the reason is not repeated under the row.
    expect(screen.getByText("cobrado")).toBeInTheDocument();
    expect(screen.queryByText(/cobro registrado/i)).toBeNull();
    expect(screen.queryByRole("button", { name: "Registrar cobro" })).toBeNull();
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
    // #599: anulados y reemplazados stay hidden until the operator asks for them.
    fireEvent.click(screen.getByRole("checkbox", { name: "Mostrar anulados y reemplazados" }));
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

// #599 — decisión del PO del 30 de noviembre: al corregir un corte antiguo, si
// la operadora deja la tasa sin editar se conserva la tasa histórica guardada;
// vista previa y escritura leen ESE valor. Una edición explícita usa el decimal
// exacto escrito, aunque diga el mismo porcentaje. «Sin editar» significa que
// no escribió en el campo de ESTA corrección (no que el texto sea igual).
describe("#599 (PO 30-nov): la corrección usa una sola tasa en la vista previa y al guardar", () => {
  const PUNTO = { id: "store_olivia__mostrador", storeId: "store_olivia", name: "Mostrador centro", active: true, commissionRate: 0.2, createdAt: NOW, updatedAt: NOW };
  const PRECIO = 500; // $5.00 por pieza
  const GUARDADA = "Se conserva la comisión guardada del corte.";
  const ESCRITA = "Se usa la comisión que escribiste, en lugar de la guardada.";

  function conCorteGuardado(comision: { commissionRate?: number; commissionRateDecimal?: string }) {
    state.points = [PUNTO];
    state.pointEntries = [
      { id: "pe1", storeId: "store_olivia", pointId: PUNTO.id, productId: "p1", productName: "Reloj Citizen", entryDate: "2026-11-01",
        quantity: 5, consumedQty: 2, markedPriceCents: PRECIO, unitCostCents: 250, createdAt: NOW, updatedAt: NOW } as PointEntry,
    ];
    state.pointOperations = [{
      id: "corte_tasa", storeId: "store_olivia", pointId: PUNTO.id, kind: "corte" as const, status: "pendiente_de_cobro" as const,
      effectiveDate: "2026-11-20", confirmedBy: "u1", confirmedAt: "2026-11-20T12:00:00.000Z",
      lines: [{ productId: "p1", markedPriceCents: PRECIO, soldQty: 2 }], writeOffs: [],
      saleAllocations: [{ lineIndex: 0, allocations: [{ entryId: "pe1", quantity: 2 }] }], writeOffAllocations: [],
      totals: { grossSaleCents: 1000, commissionCents: 200, netCents: 800, soldCostCents: 500, pendingCostUnits: 0, writeOffCostCents: 0, writeOffPendingUnits: 0, resultCents: 300, remainingUnits: 3 },
      ...comision,
    }];
  }

  // The mock answers the way the callable reads the rate: the stored one when
  // the request omits it, else the supplied decimal (requireCutCommission), and
  // the plan in lockstep with the server — so each test asserts what gets SAVED.
  function elCallableGuardaComoElServidor() {
    const corte = state.pointOperations[0];
    mocks.correctPointCut.mockImplementation(async (params: {
      commissionRate?: number; commissionRateDecimal?: string;
      lines: Array<{ productId: string; markedPriceCents: number; soldQty: number }>;
      writeOffs: never[];
    }) => {
      const rate = params.commissionRate === undefined
        ? corte.commissionRateDecimal ?? corte.commissionRate
        : params.commissionRateDecimal ?? params.commissionRate;
      const plan = planCorte(state.pointEntries, params.lines, params.writeOffs, rate ?? 0, corte.effectiveDate);
      return { corrected: true, corteId: "corte_corr_n1", totals: plan.totals };
    });
  }

  function abrirCorreccion() {
    mount();
    fireEvent.click(screen.getByText("Mostrador centro"));
    fireEvent.click(screen.getByRole("tab", { name: "Cortes" }));
    fireEvent.click(screen.getByRole("button", { name: "Corregir corte" }));
    return screen.getByRole("dialog", { name: "Corregir corte" });
  }
  const corregido = (dialog: HTMLElement) => within(dialog).getByText(/^Corregido:/).textContent ?? "";
  const confirmar = (dialog: HTMLElement, motivo: string) => {
    fireEvent.change(within(dialog).getByLabelText("Motivo de la corrección"), { target: { value: motivo } });
    fireEvent.click(within(dialog).getAllByRole("button", { name: "Corregir corte" }).slice(-1)[0]);
  };

  it("el diálogo abre con el foco en las piezas de la primera fila, nunca en la comisión que se debe conservar", () => {
    conCorteGuardado({ commissionRate: 19.9 / 100 });
    const dialog = abrirCorreccion();
    expect(within(dialog).getByLabelText("Vendidas")).toHaveFocus();
    expect(within(dialog).getByLabelText("Comisión del corte (%)")).not.toHaveFocus();
    // Con el foco donde abre, una tecla a ciegas no toca la tasa guardada.
    fireEvent.change(document.activeElement as HTMLInputElement, { target: { value: "1" } });
    expect(within(dialog).getByLabelText("Comisión del corte (%)")).toHaveValue("19.9");
    expect(within(dialog).getByText(GUARDADA)).toBeInTheDocument();
  });

  it("sin tocar la tasa: vista previa y guardado leen la tasa histórica — 19.899999…% guardado da comisión $0.99 y neto $4.01", async () => {
    conCorteGuardado({ commissionRate: 19.9 / 100 });
    elCallableGuardaComoElServidor();
    const dialog = abrirCorreccion();
    expect(within(dialog).getByLabelText("Comisión del corte (%)")).toHaveValue("19.9");
    // Antes de confirmar se lee cuál aplica: la guardada.
    expect(within(dialog).getByText(GUARDADA)).toBeInTheDocument();
    expect(within(dialog).queryByText(ESCRITA)).toBeNull();
    fireEvent.change(within(dialog).getByLabelText("Vendidas"), { target: { value: "1" } });
    // La vista previa: un solo redondeo sobre el bruto, con la tasa guardada tal
    // como la lee el callable (el número 0.19899999999999998, no el 19.9% que se ve).
    expect(corregido(dialog)).toBe("Corregido: 1 pieza · comisión $0.99 · neto $4.01");
    // Cambiar las piezas no cuenta como editar la tasa.
    expect(within(dialog).getByText(GUARDADA)).toBeInTheDocument();
    confirmar(dialog, "Era una pieza");
    await screen.findByText("Corte corregido. Neto por cobrar: $4.01.");
    // La petición NO vuelve a enviar la tasa: el callable conserva el número histórico…
    const peticion = mocks.correctPointCut.mock.calls[0][0];
    expect(peticion).not.toHaveProperty("commissionRate");
    expect(peticion).not.toHaveProperty("commissionRateDecimal");
    // …y lo que guarda es exactamente lo que la vista previa mostró.
    const guardado = await mocks.correctPointCut.mock.results[0].value;
    expect(guardado.totals).toMatchObject({ grossSaleCents: 500, commissionCents: 99, netCents: 401 });
  });

  it("al volver a escribir 19.9 se usa el 19.9% exacto: vista previa y guardado con comisión $1.00 y neto $4.00", async () => {
    conCorteGuardado({ commissionRate: 19.9 / 100 });
    elCallableGuardaComoElServidor();
    const dialog = abrirCorreccion();
    // The same percent typed again (an input event that leaves the stored text).
    fireEvent.input(within(dialog).getByLabelText("Comisión del corte (%)"), { target: { value: "19.9" } });
    expect(within(dialog).getByLabelText("Comisión del corte (%)")).toHaveValue("19.9");
    // El mismo porcentaje escrito cuenta como edición: se lee cuál aplica.
    expect(within(dialog).getByText(ESCRITA)).toBeInTheDocument();
    expect(within(dialog).queryByText(GUARDADA)).toBeNull();
    fireEvent.change(within(dialog).getByLabelText("Vendidas"), { target: { value: "1" } });
    expect(corregido(dialog)).toBe("Corregido: 1 pieza · comisión $1.00 · neto $4.00");
    confirmar(dialog, "Comisión al 19.9 exacto");
    await screen.findByText("Corte corregido. Neto por cobrar: $4.00.");
    expect(mocks.correctPointCut.mock.calls[0][0]).toMatchObject({ commissionRate: 0.199, commissionRateDecimal: "0.199" });
    const guardado = await mocks.correctPointCut.mock.results[0].value;
    expect(guardado.totals).toMatchObject({ commissionCents: 100, netCents: 400 });
  });

  it("un corte con texto decimal guardado: sin tocar se conserva el texto y no se vuelve a enviar la tasa", async () => {
    conCorteGuardado({ commissionRate: 0.145, commissionRateDecimal: "0.145" });
    elCallableGuardaComoElServidor();
    const dialog = abrirCorreccion();
    expect(within(dialog).getByLabelText("Comisión del corte (%)")).toHaveValue("14.5");
    expect(within(dialog).getByText(GUARDADA)).toBeInTheDocument();
    fireEvent.change(within(dialog).getByLabelText("Vendidas"), { target: { value: "1" } });
    // 500 × 0.145 = 72.5 → 73.
    expect(corregido(dialog)).toBe("Corregido: 1 pieza · comisión $0.73 · neto $4.27");
    confirmar(dialog, "Era una pieza");
    await screen.findByText("Corte corregido. Neto por cobrar: $4.27.");
    const peticion = mocks.correctPointCut.mock.calls[0][0];
    expect(peticion).not.toHaveProperty("commissionRate");
    expect(peticion).not.toHaveProperty("commissionRateDecimal");
    const guardado = await mocks.correctPointCut.mock.results[0].value;
    expect(guardado.totals).toMatchObject({ commissionCents: 73, netCents: 427 });
  });

  it("una edición a otra tasa viaja exacta y manda en la vista previa: 10% → comisión $0.50, neto $4.50", async () => {
    conCorteGuardado({ commissionRate: 0.2, commissionRateDecimal: "0.20" });
    elCallableGuardaComoElServidor();
    const dialog = abrirCorreccion();
    expect(within(dialog).getByLabelText("Comisión del corte (%)")).toHaveValue("20");
    fireEvent.change(within(dialog).getByLabelText("Comisión del corte (%)"), { target: { value: "10" } });
    expect(within(dialog).getByText(ESCRITA)).toBeInTheDocument();
    fireEvent.change(within(dialog).getByLabelText("Vendidas"), { target: { value: "1" } });
    expect(corregido(dialog)).toBe("Corregido: 1 pieza · comisión $0.50 · neto $4.50");
    confirmar(dialog, "Comisión acordada al 10");
    await screen.findByText("Corte corregido. Neto por cobrar: $4.50.");
    expect(mocks.correctPointCut.mock.calls[0][0]).toMatchObject({ commissionRate: 0.1, commissionRateDecimal: "0.10" });
    const guardado = await mocks.correctPointCut.mock.results[0].value;
    expect(guardado.totals).toMatchObject({ commissionCents: 50, netCents: 450 });
  });

  it("una tasa guardada a cero sin texto se conserva sin tocar el campo (no cuenta como «sin tasa»)", async () => {
    conCorteGuardado({ commissionRate: 0 });
    elCallableGuardaComoElServidor();
    const dialog = abrirCorreccion();
    expect(within(dialog).getByLabelText("Comisión del corte (%)")).toHaveValue("0");
    expect(within(dialog).queryByRole("alert")).toBeNull();
    expect(within(dialog).getByText(GUARDADA)).toBeInTheDocument();
    fireEvent.change(within(dialog).getByLabelText("Vendidas"), { target: { value: "1" } });
    expect(corregido(dialog)).toBe("Corregido: 1 pieza · comisión $0.00 · neto $5.00");
    confirmar(dialog, "Era una pieza");
    await screen.findByText("Corte corregido. Neto por cobrar: $5.00.");
    expect(mocks.correctPointCut.mock.calls[0][0]).not.toHaveProperty("commissionRate");
    const guardado = await mocks.correctPointCut.mock.results[0].value;
    expect(guardado.totals).toMatchObject({ commissionCents: 0, netCents: 500 });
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
    const fila = `${COLLAR} · Dorado champán`;
    fireEvent.click(await screen.findByLabelText(`Seleccionar ${fila}`));
    // Escritorio y móvil renderizan su propio campo de piezas.
    fireEvent.change(screen.getAllByLabelText(`Piezas de ${fila}`)[0], { target: { value: "3" } });
    fireEvent.click(screen.getByRole("button", { name: "Volver a puntos" }));
    // #608: salir con captura pide la decisión explícita antes de descartar.
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Descartar y salir" }));
    fireEvent.click(await screen.findByRole("button", { name: /Mostrador entrada/ }));

    // La selección es la única captura (#598): en el otro punto empieza en blanco.
    expect(await screen.findByLabelText(`Seleccionar ${fila}`)).not.toBeChecked();
    expect(screen.queryAllByLabelText(`Piezas de ${fila}`)).toHaveLength(0);
    expect(screen.queryByRole("button", { name: /^Registrar corte$/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "Retirar al almacén" })).toBeNull();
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

  it("1d. la confirmación conserva una sola búsqueda en el inventario", () => {
    mount();
    abrirVitrina();
    fireEvent.click(screen.getByLabelText(`Seleccionar ${COLLAR} · Dorado champán`));
    fireEvent.click(screen.getByRole("button", { name: "Registrar corte" }));
    const dialog = screen.getByRole("dialog", { name: "Registrar corte" });
    expect(within(dialog).queryByLabelText(/Buscar/)).toBeNull();
    expect(screen.getAllByLabelText("Buscar en el punto")).toHaveLength(1);
  });

  it("2. escritorio: encabezados de columna estables y cifras a la derecha", () => {
    mount();
    abrirVitrina();
    const encabezados = ["Producto y variante", "Disponibles", "Fecha de entrega", "Precio de venta", "Costo unitario"];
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
    for (const etiqueta of ["Disponibles", "Precio de venta", "Fecha de entrega"]) {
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

  it("4a. la búsqueda de la ficha encuentra por producto o variante, sin distinguir acentos; sin resultados lo dice", () => {
    mount();
    abrirVitrina();
    const buscar = screen.getByLabelText("Buscar en el punto");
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
    fireEvent.click(screen.getByRole("checkbox", { name: `Seleccionar ${LONG_NAME} · Oro Rosa` }));
    fireEvent.click(screen.getByRole("checkbox", { name: `Seleccionar ${LONG_NAME} · Plata Vieja` }));
    fireEvent.click(screen.getByRole("button", { name: "Retirar al almacén" }));
    const dialog = screen.getByRole("dialog");
    const itemNames = [...dialog.querySelectorAll("li > p.font-semibold")].map((item) => item.textContent);
    expect(itemNames).toHaveLength(2);
    expect(itemNames[0]).toContain(`${LONG_NAME} · Oro Rosa`);
    expect(itemNames[1]).toContain(`${LONG_NAME} · Plata Vieja`);
    // El nombre no se corta: sin truncate, con quiebre de línea.
    const nameP = dialog.querySelector("li > p.font-semibold") as HTMLParagraphElement;
    expect(nameP.className).not.toContain("truncate");
    expect(nameP.className).toContain("break-words");
    expect(within(dialog).getByText(/Punto 10 → 9/)).toBeTruthy();
    expect(within(dialog).getByText(/Punto 6 → 5/)).toBeTruthy();
  });

  it("la captura del corte muestra la variante completa y el nombre sin cortar", () => {
    withTwoVariantsInPoint();
    mount();
    fireEvent.click(screen.getByText("Mostrador centro"));
    fireEvent.click(screen.getByRole("checkbox", { name: `Seleccionar ${LONG_NAME} · Oro Rosa` }));
    fireEvent.click(screen.getByRole("checkbox", { name: `Seleccionar ${LONG_NAME} · Plata Vieja` }));
    fireEvent.click(screen.getByRole("button", { name: "Registrar corte" }));
    const dialog = screen.getByRole("dialog", { name: "Registrar corte" });
    expect(within(dialog).getByText(`${LONG_NAME} · Oro Rosa`)).toBeInTheDocument();
    expect(within(dialog).getByText(`${LONG_NAME} · Plata Vieja`)).toBeInTheDocument();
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
    fireEvent.click(screen.getByLabelText("Seleccionar Perfume"));
    fireEvent.change(screen.getAllByLabelText("Piezas de Perfume")[0], { target: { value: "2" } });
    fireEvent.click(screen.getByRole("button", { name: "Registrar corte" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirmar corte" }));
    await screen.findByText(/Corte registrado/i);
    expect(mocks.registerPointCut).toHaveBeenCalledTimes(1);
    expect(mocks.registerPointCut.mock.calls[0][0]).toMatchObject({
      storeId: "store_olivia",
      pointId: PUNTO,
      lines: [{ productId: "p1", markedPriceCents: 95000, soldQty: 2 }],
    });
    expect(enLaFicha()).toBeInTheDocument();

    // 2. Retiro: 1 cartera Café devuelta al almacén (quedan 2 de 3).
    fireEvent.click(screen.getByLabelText("Seleccionar Cartera · Café"));
    fireEvent.change(screen.getAllByLabelText("Piezas de Cartera · Café")[0], { target: { value: "1" } });
    fireEvent.click(screen.getByRole("button", { name: "Retirar al almacén" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirmar retiro" }));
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

// #599 — la comisión SUGERIDA del punto se edita desde la ficha y sólo aplica
// hacia adelante: los cortes ya registrados conservan su tasa y sus importes.
// Un rechazo se lee DENTRO del diálogo (los avisos flotantes quedan debajo
// del velo), con la misma disciplina que «Editar punto» (#581).
describe("#599 comisión del punto: la sugerencia se edita y sólo aplica hacia adelante", () => {
  const PUNTO = { id: "store_olivia__mostrador", storeId: "store_olivia", name: "Mostrador centro", active: true, commissionRate: 0.2, createdAt: NOW, updatedAt: NOW };
  const CORTE_PASADO = {
    id: "corte_octubre", storeId: "store_olivia", pointId: PUNTO.id, kind: "corte" as const,
    status: "cobrado" as const, effectiveDate: "2026-10-30", commissionRate: 0.2, confirmedBy: "u1", confirmedAt: "2026-10-30T12:00:00.000Z",
    lines: [{ productId: "p1", markedPriceCents: 10000, soldQty: 1 }], writeOffs: [], saleAllocations: [], writeOffAllocations: [],
    totals: { grossSaleCents: 10000, commissionCents: 2000, netCents: 8000, soldCostCents: 5000, pendingCostUnits: 0, writeOffCostCents: 0, writeOffPendingUnits: 0, resultCents: 3000, remainingUnits: 9 },
  };
  const MOVIMIENTOS = () => [
    mocks.registerPointCut, mocks.registerPointCutPayment, mocks.correctPointCut, mocks.annulPointCut, mocks.stockPoint,
    mocks.withdrawFromPoint, mocks.deliverPointExhibitors, mocks.confirmExhibitorCost, mocks.withdrawPointExhibitors,
    mocks.convertOrderToFirstSurtido, mocks.renamePoint, mocks.savePoint,
  ];

  function withPointAndPastCorte(commission: Partial<typeof PUNTO> & { commissionRateDecimal?: string } = {}) {
    state.points = [{ ...PUNTO, ...commission }];
    state.pointEntries = [
      { id: "pe1", storeId: "store_olivia", pointId: PUNTO.id, productId: "p1", productName: "Reloj Citizen", entryDate: "2026-11-01", quantity: 10, consumedQty: 1,
        markedPriceCents: 10000, unitCostCents: 5000, createdAt: NOW, updatedAt: NOW } as PointEntry,
    ];
    state.pointOperations = [CORTE_PASADO];
  }

  function abrirComision() {
    fireEvent.click(screen.getByText("Mostrador centro"));
    fireEvent.click(screen.getByRole("button", { name: "Comisión del punto" }));
    return screen.getByRole("dialog", { name: "Comisión del punto" });
  }

  it("abre con la sugerencia actual, explica que sólo aplica a cortes nuevos y guarda la tasa nueva sin tocar ningún corte", async () => {
    withPointAndPastCorte();
    mount();
    const dialog = abrirComision();
    const campo = within(dialog).getByLabelText("Comisión sugerida (%)");
    expect(campo).toHaveValue("20");
    // La regla está a la vista ANTES de guardar.
    expect(within(dialog).getByText(/cortes ya registrados conservan su comisión/i)).toBeInTheDocument();

    fireEvent.change(campo, { target: { value: "15,5" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar" }));
    await screen.findByText(/Comisión del punto actualizada/i);

    expect(mocks.updatePointCommission).toHaveBeenCalledTimes(1);
    // Lo que viaja: el punto tal como se abrió (para detectar un cambio ajeno) y la tasa exacta.
    expect(mocks.updatePointCommission).toHaveBeenCalledWith(
      expect.objectContaining({ id: PUNTO.id, storeId: "store_olivia", commissionRate: 0.2 }),
      { rate: 0.155, decimal: "0.155" },
    );
    // Sólo hacia adelante: ningún corte, cobro ni movimiento se reescribe.
    for (const movimiento of MOVIMIENTOS()) expect(movimiento).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Comisión del punto" })).toBeNull());
  });

  it("la tasa nueva se sugiere en el corte siguiente; el corte pasado conserva la suya", async () => {
    withPointAndPastCorte();
    mount();
    const dialog = abrirComision();
    fireEvent.change(within(dialog).getByLabelText("Comisión sugerida (%)"), { target: { value: "15,5" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar" }));
    await screen.findByText(/Comisión del punto actualizada/i);
    // El listener de puntos refresca la ficha con lo guardado.
    state.points = [{ ...PUNTO, commissionRate: 0.155, commissionRateDecimal: "0.155" }];

    // La captura de #597/#598: la selección del inventario abre el diálogo ya con la sugerencia nueva.
    // (El cambio de pestaña representa la nueva pintada que provoca el listener.)
    fireEvent.click(screen.getByRole("tab", { name: "Cortes" }));
    fireEvent.click(screen.getByRole("tab", { name: "Inventario" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Seleccionar Reloj Citizen" }));
    fireEvent.click(screen.getByRole("button", { name: "Registrar corte" }));
    const corte = screen.getByRole("dialog", { name: "Registrar corte" });
    expect(within(corte).getByLabelText("Comisión (%)")).toHaveAttribute("placeholder", "15.5");
    expect(within(corte).getByLabelText("Comisión (%)")).toHaveValue("15.5");
    expect(within(corte).getByText("Comisión (15.5%)").closest("div")?.textContent).toContain("$15.50");
    expect(within(corte).getByText(/Neto para /).closest("div")?.textContent).toContain("$84.50");
    fireEvent.click(within(corte).getByRole("button", { name: "Volver a selección" }));

    fireEvent.click(screen.getByRole("tab", { name: "Cortes" }));
    fireEvent.click(screen.getByRole("button", { name: "Ver detalle del corte" }));
    const detalle = screen.getByRole("dialog", { name: "Detalle del corte" });
    expect(within(detalle).getByText(/Comisión \(20%\)/)).toBeInTheDocument();
    expect(within(detalle).getByText("$80.00")).toBeInTheDocument();
  });

  it("#604 una sugerencia prellenada 19.9% conserva la fracción exacta si no se edita", async () => {
    withPointAndPastCorte({ commissionRate: 0.19899999999999998 });
    mount();
    fireEvent.click(screen.getByText("Mostrador centro"));
    fireEvent.click(screen.getByRole("tab", { name: "Cortes" }));
    fireEvent.click(screen.getByRole("tab", { name: "Inventario" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Seleccionar Reloj Citizen" }));
    fireEvent.click(screen.getByRole("button", { name: "Registrar corte" }));
    const corte = screen.getByRole("dialog", { name: "Registrar corte" });
    const rateField = within(corte).getByLabelText("Comisión (%)");
    expect(rateField).toHaveValue("19.9");
    fireEvent.click(within(corte).getByRole("button", { name: "Confirmar corte" }));
    await waitFor(() => expect(mocks.registerPointCut).toHaveBeenCalledWith(expect.objectContaining({
        commissionRate: 0.19899999999999998,
        commissionRateDecimal: "0.19899999999999998",
      })));
  });

  it("#599 escribir explícitamente el 19.9% prellenado aplica el decimal escrito", async () => {
    withPointAndPastCorte({ commissionRate: 0.19899999999999998 });
    mount();
    fireEvent.click(screen.getByText("Mostrador centro"));
    fireEvent.click(screen.getByRole("tab", { name: "Cortes" }));
    fireEvent.click(screen.getByRole("tab", { name: "Inventario" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Seleccionar Reloj Citizen" }));
    fireEvent.click(screen.getByRole("button", { name: "Registrar corte" }));
    const corte = screen.getByRole("dialog", { name: "Registrar corte" });
    fireEvent.input(within(corte).getByLabelText("Comisión (%)"), { target: { value: "19.9" } });
    fireEvent.click(within(corte).getByRole("button", { name: "Confirmar corte" }));
    await waitFor(() => expect(mocks.registerPointCut).toHaveBeenCalledWith(expect.objectContaining({
        commissionRate: 0.199,
        commissionRateDecimal: "0.199",
      })));
  });

  it("cero es una comisión válida", async () => {
    withPointAndPastCorte();
    mount();
    const dialog = abrirComision();
    fireEvent.change(within(dialog).getByLabelText("Comisión sugerida (%)"), { target: { value: "0" } });
    expect(within(dialog).getByRole("button", { name: "Guardar" })).toBeEnabled();
    expect(within(dialog).queryByRole("alert")).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar" }));
    await screen.findByText(/Comisión del punto actualizada/i);
    expect(mocks.updatePointCommission).toHaveBeenCalledWith(expect.objectContaining({ id: PUNTO.id }), { rate: 0, decimal: "0.00" });
  });

  // #599 — hallazgo «Moderado» de la revisión de código: la comparación sólo
  // miraba el número; 58 y 57.999999999999999999 son ambos 0.58, así que
  // «Guardar» quedaba deshabilitado aunque sobre 25 centavos comisionen 15 y 14.
  it("#599 (Moderado): «Guardar» distingue decimales exactos que difieren en centavos — 57.999999999999999999% sí se guarda", async () => {
    withPointAndPastCorte({ commissionRate: 0.58, commissionRateDecimal: "0.58" });
    mount();
    const dialog = abrirComision();
    const campo = within(dialog).getByLabelText("Comisión sugerida (%)");
    const guardar = within(dialog).getByRole("button", { name: "Guardar" });
    expect(campo).toHaveValue("58");
    expect(guardar).toBeDisabled();
    // El mismo valor exacto escrito de otra forma: nada que guardar.
    fireEvent.change(campo, { target: { value: "58.0" } });
    expect(guardar).toBeDisabled();
    fireEvent.change(campo, { target: { value: "58,000" } });
    expect(guardar).toBeDisabled();
    // Otro valor exacto que el número binario no distingue: sí hay qué guardar.
    fireEvent.change(campo, { target: { value: "57.999999999999999999" } });
    expect(guardar).toBeEnabled();
    expect(within(dialog).queryByRole("alert")).toBeNull();
    fireEvent.click(guardar);
    await screen.findByText(/Comisión del punto actualizada/i);
    expect(mocks.updatePointCommission).toHaveBeenCalledTimes(1);
    expect(mocks.updatePointCommission).toHaveBeenCalledWith(
      expect.objectContaining({ id: PUNTO.id, commissionRate: 0.58, commissionRateDecimal: "0.58" }),
      { rate: 0.58, decimal: "0.57999999999999999999" },
    );
  });

  it("#599 (Moderado): con la tasa histórica sólo como número, «58» no cambia nada y «58.000001» sí se guarda", async () => {
    withPointAndPastCorte({ commissionRate: 0.58 });
    mount();
    const dialog = abrirComision();
    const campo = within(dialog).getByLabelText("Comisión sugerida (%)");
    const guardar = within(dialog).getByRole("button", { name: "Guardar" });
    expect(campo).toHaveValue("58");
    expect(guardar).toBeDisabled();
    fireEvent.change(campo, { target: { value: "58.000001" } });
    expect(guardar).toBeEnabled();
    fireEvent.click(guardar);
    await screen.findByText(/Comisión del punto actualizada/i);
    // Lo que viaja: el punto tal como se abrió (sin texto decimal) y el decimal exacto escrito.
    const [abierto, tasa] = mocks.updatePointCommission.mock.calls[0];
    expect(abierto).toMatchObject({ id: PUNTO.id, commissionRate: 0.58 });
    expect(abierto.commissionRateDecimal).toBeUndefined();
    expect(tasa).toEqual({ rate: 0.58000001, decimal: "0.58000001" });
  });

  it("#599 (Moderado): un punto histórico sin sugerencia puede recibirla; «Guardar» no se queda bloqueado", async () => {
    withPointAndPastCorte({ commissionRate: undefined });
    mount();
    const dialog = abrirComision();
    const campo = within(dialog).getByLabelText("Comisión sugerida (%)");
    expect(campo).toHaveValue("20");
    // El 20% que se ve es el valor por omisión, no una tasa guardada: guardarlo sí cambia el punto.
    expect(within(dialog).getByRole("button", { name: "Guardar" })).toBeEnabled();
    fireEvent.change(campo, { target: { value: "15" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar" }));
    await screen.findByText(/Comisión del punto actualizada/i);
    const [abierto, tasa] = mocks.updatePointCommission.mock.calls[0];
    expect(abierto).toMatchObject({ id: PUNTO.id });
    expect(abierto.commissionRate).toBeUndefined();
    expect(abierto.commissionRateDecimal).toBeUndefined();
    expect(tasa).toEqual({ rate: 0.15, decimal: "0.15" });
  });

  it("un porcentaje fuera de 0 a 100 se explica dentro del diálogo y no se guarda", () => {
    withPointAndPastCorte();
    mount();
    const dialog = abrirComision();
    for (const invalido of ["120", "abc", "-5", "58.", ""]) {
      fireEvent.change(within(dialog).getByLabelText("Comisión sugerida (%)"), { target: { value: invalido } });
      expect(within(dialog).getByRole("alert")).toHaveTextContent("Escribe un porcentaje entre 0 y 100.");
      expect(within(dialog).getByRole("button", { name: "Guardar" })).toBeDisabled();
    }
    expect(mocks.updatePointCommission).not.toHaveBeenCalled();
    // Corregir el dato retira el aviso.
    fireEvent.change(within(dialog).getByLabelText("Comisión sugerida (%)"), { target: { value: "12,5" } });
    expect(within(dialog).queryByRole("alert")).toBeNull();
    expect(within(dialog).getByRole("button", { name: "Guardar" })).toBeEnabled();
  });

  it("un rechazo al guardar se lee dentro del diálogo, conserva lo capturado y acepta un reintento", async () => {
    withPointAndPastCorte();
    mocks.updatePointCommission.mockRejectedValueOnce(new PointCommissionRefusal("La comisión del punto cambió. Vuelve a abrir la configuración para revisarla."));
    mocks.updatePointCommission.mockRejectedValueOnce(new Error("Missing or insufficient permissions."));
    mount();
    const dialog = abrirComision();
    fireEvent.change(within(dialog).getByLabelText("Comisión sugerida (%)"), { target: { value: "10" } });

    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("La comisión del punto cambió. Vuelve a abrir la configuración para revisarla.");
    expect(within(dialog).getByLabelText("Comisión sugerida (%)")).toHaveValue("10");
    expect(within(dialog).getByLabelText("Comisión sugerida (%)")).toHaveFocus();

    // Un rechazo sin motivo entendible nunca llega en inglés: se explica en español.
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar" }));
    await waitFor(() => expect(within(dialog).getByRole("alert")).toHaveTextContent("No se pudo guardar la comisión. Intenta de nuevo."));
    expect(screen.queryByRole("dialog", { name: "Comisión del punto" })).toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar" }));
    await screen.findByText(/Comisión del punto actualizada/i);
    expect(mocks.updatePointCommission).toHaveBeenCalledTimes(3);
  });

  it("cancelar no toca el punto", async () => {
    withPointAndPastCorte();
    mount();
    const dialog = abrirComision();
    fireEvent.change(within(dialog).getByLabelText("Comisión sugerida (%)"), { target: { value: "10" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancelar" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Comisión del punto" })).toBeNull());
    expect(mocks.updatePointCommission).not.toHaveBeenCalled();
    // Al reabrir arranca de la sugerencia guardada, no de lo que se abandonó.
    expect(within(abrirComision()).getByLabelText("Comisión sugerida (%)")).toHaveValue("20");
  });

  it("mientras guarda, el diálogo no se cierra ni se envía dos veces", async () => {
    withPointAndPastCorte();
    let release: (value: undefined) => void = () => {};
    mocks.updatePointCommission.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    mount();
    const dialog = abrirComision();
    fireEvent.change(within(dialog).getByLabelText("Comisión sugerida (%)"), { target: { value: "10" } });
    const guardar = within(dialog).getByRole("button", { name: "Guardar" });
    fireEvent.click(guardar);

    expect(guardar).toBeDisabled();
    expect(within(dialog).getByRole("button", { name: "Cancelar" })).toBeDisabled();
    expect(within(dialog).getByLabelText("Comisión sugerida (%)")).toBeDisabled();
    fireEvent.keyDown(window, { key: "Escape" });
    fireEvent.click(guardar);
    expect(screen.getByRole("dialog", { name: "Comisión del punto" })).toBeInTheDocument();
    expect(mocks.updatePointCommission).toHaveBeenCalledTimes(1);

    release(undefined);
    await screen.findByText(/Comisión del punto actualizada/i);
    expect(mocks.updatePointCommission).toHaveBeenCalledTimes(1);
  });

  it("el diálogo abierto no viaja a la ficha de otro punto por el historial", async () => {
    withPointAndPastCorte();
    state.points.push({ id: "store_olivia__vitrina", storeId: "store_olivia", name: "Vitrina plaza", active: true, commissionRate: 0.1, createdAt: NOW, updatedAt: NOW });
    mount();
    const dialog = abrirComision();
    fireEvent.change(within(dialog).getByLabelText("Comisión sugerida (%)"), { target: { value: "33" } });

    window.history.back();
    fireEvent.click(await screen.findByRole("button", { name: /Vitrina plaza/ }));
    await screen.findByRole("button", { name: "Volver a puntos" });
    // La ficha nueva no hereda el diálogo ni lo capturado para el otro punto.
    expect(screen.queryByRole("dialog", { name: "Comisión del punto" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Comisión del punto" }));
    expect(within(screen.getByRole("dialog", { name: "Comisión del punto" })).getByLabelText("Comisión sugerida (%)")).toHaveValue("10");
    expect(mocks.updatePointCommission).not.toHaveBeenCalled();
  });
});

// #599 — la comisión EFECTIVA se confirma en cada corte: el campo «Comisión
// (%)» arranca sugiriendo la del punto y la operadora puede cambiarla sólo
// para ese corte. Lo que viaja es la fracción y su texto decimal exacto.
describe("#599 comisión efectiva del corte: se confirma en cada captura", () => {
  function withStock() {
    state.points = [
      { id: "store_olivia__mostrador", storeId: "store_olivia", name: "Mostrador centro", active: true, commissionRate: 0.2, createdAt: NOW, updatedAt: NOW },
    ];
    state.pointEntries = [
      { id: "pe1", storeId: "store_olivia", pointId: "store_olivia__mostrador", productId: "p1",
        productName: "Reloj Citizen", entryDate: "2026-11-01", quantity: 10, consumedQty: 0,
        markedPriceCents: 10000, unitCostCents: 5000, createdAt: NOW, updatedAt: NOW } as PointEntry,
    ];
    state.pointOperations = [];
  }

  // La captura de #597/#598: la selección del inventario (1 pieza) abre el diálogo «Registrar corte».
  function abrirCaptura() {
    mount();
    fireEvent.click(screen.getByText("Mostrador centro"));
    fireEvent.click(screen.getByRole("checkbox", { name: "Seleccionar Reloj Citizen" }));
    fireEvent.click(screen.getByRole("button", { name: "Registrar corte" }));
    return within(screen.getByRole("dialog", { name: "Registrar corte" }));
  }
  const resumen = (dialog: ReturnType<typeof within>, texto: RegExp | string) => dialog.getByText(texto).closest("div")?.textContent;

  it("sin capturar nada se usa la sugerencia del punto; una tasa distinta cambia el resumen y viaja exacta", async () => {
    withStock();
    const dialogo = abrirCaptura();
    // Una pieza de $100 al 20% sugerido.
    expect(resumen(dialogo, "Comisión (20%)")).toContain("$20.00");
    expect(dialogo.getByLabelText("Comisión (%)")).toHaveAttribute("placeholder", "20");

    fireEvent.change(dialogo.getByLabelText("Comisión (%)"), { target: { value: "58,5" } });
    expect(resumen(dialogo, "Comisión (58.5%)")).toContain("$58.50");
    expect(resumen(dialogo, /Neto para /)).toContain("$41.50");

    fireEvent.click(dialogo.getByRole("button", { name: "Confirmar corte" }));
    await screen.findByText(/Corte registrado/i);
    expect(mocks.registerPointCut).toHaveBeenCalledWith(expect.objectContaining({
      commissionRate: 0.585,
      commissionRateDecimal: "0.585",
      lines: [{ productId: "p1", markedPriceCents: 10000, soldQty: 1 }],
    }));
  });

  it("cero es una comisión efectiva válida: el neto es la venta completa", async () => {
    withStock();
    const dialogo = abrirCaptura();
    fireEvent.change(dialogo.getByLabelText("Comisión (%)"), { target: { value: "0" } });
    expect(resumen(dialogo, "Comisión (0%)")).toContain("$0.00");
    expect(resumen(dialogo, /Neto para /)).toContain("$100.00");
    expect(dialogo.queryByRole("alert")).toBeNull();

    fireEvent.click(dialogo.getByRole("button", { name: "Confirmar corte" }));
    await screen.findByText(/Corte registrado/i);
    expect(mocks.registerPointCut).toHaveBeenCalledWith(expect.objectContaining({ commissionRate: 0, commissionRateDecimal: "0.00" }));
  });

  it("una comisión efectiva que no está entre 0 y 100 se explica junto al campo y no se registra", () => {
    withStock();
    const dialogo = abrirCaptura();
    for (const invalido of ["120", "abc", "-5", "58."]) {
      fireEvent.change(dialogo.getByLabelText("Comisión (%)"), { target: { value: invalido } });
      expect(dialogo.getByRole("alert")).toHaveTextContent("Escribe un porcentaje entre 0 y 100");
      expect(dialogo.getByRole("button", { name: "Confirmar corte" })).toBeDisabled();
    }
    // #598: what depends on the rate is never painted with another one.
    expect(dialogo.getByText("Comisión (revisa el porcentaje)")).toBeInTheDocument();
    expect(dialogo.queryByText(/^Comisión \(\d/)).toBeNull();
    expect(mocks.registerPointCut).not.toHaveBeenCalled();
    // Al corregir el porcentaje, el resumen y el botón vuelven.
    fireEvent.change(dialogo.getByLabelText("Comisión (%)"), { target: { value: "10" } });
    expect(dialogo.queryByRole("alert")).toBeNull();
    expect(resumen(dialogo, "Comisión (10%)")).toContain("$10.00");
    expect(dialogo.getByRole("button", { name: "Confirmar corte" })).toBeEnabled();
  });
});

// #599 — historial por periodo con anulados y reemplazados ocultos por
// defecto, y el detalle de un corte por pieza y por lote: bruto, comisión,
// neto, costo y cobros, todo leído de lo que guardaron los callables.
describe("#599 historial por periodo y detalle del corte", () => {
  const PUNTO = { id: "store_olivia__mostrador", storeId: "store_olivia", name: "Mostrador centro", active: true, commissionRate: 0.2, createdAt: NOW, updatedAt: NOW };
  const entrada = (id: string, extra: Partial<PointEntry> = {}): PointEntry =>
    ({ id, storeId: "store_olivia", pointId: PUNTO.id, productId: "p2", variantId: "v-cafe", productName: "Cartera de piel", variantColor: "Café",
      entryDate: "2026-11-12", quantity: 5, consumedQty: 0, markedPriceCents: 68000, unitCostCents: 30000, createdAt: NOW, updatedAt: NOW, ...extra } as PointEntry);
  const CORTE_DETALLE = {
    id: "corte_detalle", storeId: "store_olivia", pointId: PUNTO.id, kind: "corte" as const,
    status: "cobrado" as const, effectiveDate: "2026-11-26", commissionRate: 0.2, commissionRateDecimal: "0.20",
    observations: "Revisión de exhibidor",
    confirmedBy: "u1", confirmedAt: "2026-11-26T12:00:00.000Z",
    lines: [{ productId: "p2", variantId: "v-cafe", markedPriceCents: 68000, soldQty: 3 }],
    writeOffs: [{ productId: "p2", variantId: "v-negra", markedPriceCents: 68000, qty: 1, reason: "Rayada en mostrador" }],
    saleAllocations: [{ lineIndex: 0, allocations: [{ entryId: "pe-cafe-1", quantity: 2 }, { entryId: "pe-cafe-2", quantity: 1 }] }],
    writeOffAllocations: [{ lineIndex: 0, allocations: [{ entryId: "pe-negra", quantity: 1 }] }],
    totals: { grossSaleCents: 204000, commissionCents: 40800, netCents: 163200, soldCostCents: 92000, pendingCostUnits: 0, writeOffCostCents: 30000, writeOffPendingUnits: 0, resultCents: 41200, remainingUnits: 10 },
  };
  const COBRO = { id: "cobro_1", storeId: "store_olivia", pointId: PUNTO.id, kind: "cobro" as const, corteId: "corte_detalle",
    amountCents: 163200, method: "cash" as const, date: "2026-12-03", confirmedBy: "u1", confirmedAt: "2026-12-03T12:00:00.000Z" };

  function withDetalle() {
    state.points = [PUNTO];
    state.pointEntries = [
      entrada("pe-cafe-1"),
      entrada("pe-cafe-2", { entryDate: "2026-11-20", unitCostCents: 32000 }),
      entrada("pe-negra", { variantId: "v-negra", variantColor: "Negra", quantity: 4 }),
    ];
    state.pointOperations = [COBRO, CORTE_DETALLE];
  }

  function abrirCortes() {
    mount();
    fireEvent.click(screen.getByText("Mostrador centro"));
    fireEvent.click(screen.getByRole("tab", { name: "Cortes" }));
    while (screen.queryByRole("button", { name: /Cargar más/ })) {
      fireEvent.click(screen.getByRole("button", { name: /Cargar más/ }));
    }
  }
  const filas = () => screen.queryAllByRole("button", { name: "Ver detalle del corte" }).length;
  const cifra = (scope: HTMLElement, etiqueta: string) => within(scope).getByText(etiqueta).closest("div")?.textContent ?? "";

  it("detalle por pieza y por lote: bruto, comisión, neto, costo, bajas y los cobros guardados", () => {
    withDetalle();
    abrirCortes();
    // La fila ya resume piezas, venta y comisión antes de abrir el detalle.
    const fila = document.getElementById("cut-row-corte_detalle") as HTMLElement;
    expect(within(fila).getByText("3 piezas + 1 de baja")).toBeInTheDocument();
    const rowCells = within(fila).getAllByRole("cell").map((celda) => celda.textContent ?? "");
    expect(rowCells).toHaveLength(7);
    expect(rowCells[0]).toContain("26 nov 2026");
    expect(rowCells[1]).toBe("cobrado");
    expect(rowCells[2]).toContain("3 piezas + 1 de baja");
    expect(rowCells[3]).toBe("Venta $2,040.00");
    expect(rowCells[4]).toBe("Comisión $408.00");
    expect(rowCells[5]).toBe("neto $1,632.00");
    expect(rowCells[6]).toBe("Ver detalle del corte");
    fireEvent.click(screen.getByRole("button", { name: "Ver detalle del corte" }));

    const detalle = screen.getByRole("dialog", { name: "Detalle del corte" });
    expect(within(detalle).getByText(/26 nov\.?\s*2026 · cobrado/)).toBeInTheDocument();
    expect(within(detalle).getByText(/Observaciones:/)).toBeInTheDocument();
    expect(within(detalle).getByText("Revisión de exhibidor")).toBeInTheDocument();
    expect(within(detalle).getByText("Cartera de piel · Café")).toBeInTheDocument();
    expect(within(detalle).getByText("3 piezas × $680.00 = $2,040.00")).toBeInTheDocument();
    // Cada lote (entrega) con su fecha y su costo por pieza.
    expect(within(detalle).getByText(/^2 de la entrega del 12 nov\.?\s*2026 · \$300\.00 por pieza$/)).toBeInTheDocument();
    expect(within(detalle).getByText(/^1 de la entrega del 20 nov\.?\s*2026 · \$320\.00 por pieza$/)).toBeInTheDocument();
    expect(within(detalle).getByText("Baja · Cartera de piel · Negra · 1 pieza · Rayada en mostrador")).toBeInTheDocument();
    expect(within(detalle).getByText(/^1 de la entrega del 12 nov\.?\s*2026 · \$300\.00 por pieza$/)).toBeInTheDocument();
    // Los importes guardados: el neto se explica desde el bruto, la comisión y el costo.
    expect(cifra(detalle, "Venta bruta")).toContain("$2,040.00");
    expect(cifra(detalle, "Comisión (20%)")).toContain("$408.00");
    expect(cifra(detalle, "Neto para Olivia")).toContain("$1,632.00");
    expect(cifra(detalle, "Costo de mercancía vendida")).toContain("$920.00");
    expect(cifra(detalle, "Ganancia después de comisión")).toContain("$712.00");
    expect(cifra(detalle, "Costo de las bajas")).toContain("$300.00");
    expect(cifra(detalle, "Resultado después de bajas")).toContain("$412.00");
    // Los cobros guardados del corte.
    expect(within(detalle).getByText("Cobros registrados")).toBeInTheDocument();
    expect(within(detalle).getByText(/^3 dic\.?\s*2026 · Efectivo · \$1,632\.00$/)).toBeInTheDocument();
    // La comisión se lee con la tasa histórica del corte, no con la sugerencia del punto.
    expect(within(detalle).queryByText(/Sin cobros registrados/)).toBeNull();
  });

  it("un corte archivado conserva visible la observación de su registro original", () => {
    withDetalle();
    state.pointOperations = [{ ...CORTE_DETALLE, status: "anulado" }];
    abrirCortes();
    fireEvent.click(screen.getByLabelText("Mostrar anulados y reemplazados"));
    fireEvent.click(screen.getByRole("button", { name: "Ver detalle del corte" }));
    const detalle = screen.getByRole("dialog", { name: "Detalle del corte" });
    expect(within(detalle).getByText("Revisión de exhibidor")).toBeInTheDocument();
  });

  it("sin cobros lo dice; un costo pendiente se nombra y nunca se inventa", () => {
    withDetalle();
    state.pointOperations = [{
      ...CORTE_DETALLE, id: "corte_pendiente", status: "pendiente_de_cobro", commissionRate: 0.58, commissionRateDecimal: "0.58",
      writeOffs: [], writeOffAllocations: [],
      totals: { ...CORTE_DETALLE.totals, commissionCents: 118320, netCents: 85680, soldCostCents: null, pendingCostUnits: 1, writeOffCostCents: 0, resultCents: null },
    }];
    state.pointEntries[1] = entrada("pe-cafe-2", { entryDate: "2026-11-20", unitCostCents: undefined });
    abrirCortes();
    fireEvent.click(screen.getByRole("button", { name: "Ver detalle del corte" }));
    const detalle = screen.getByRole("dialog", { name: "Detalle del corte" });
    expect(within(detalle).getByText(/^1 de la entrega del 20 nov\.?\s*2026 · Costo pendiente$/)).toBeInTheDocument();
    // El lote sin costo, la mercancía vendida y la ganancia lo dicen; nada se inventa.
    expect(within(detalle).getAllByText("Costo pendiente")).toHaveLength(2);
    expect(cifra(detalle, "Costo de mercancía vendida")).toBe("Costo de mercancía vendidaCosto pendiente");
    expect(cifra(detalle, "Ganancia después de comisión")).toBe("Ganancia después de comisiónCosto pendiente");
    expect(cifra(detalle, "Comisión (58%)")).toContain("$1,183.20");
    expect(cifra(detalle, "Neto para Olivia")).toContain("$856.80");
    expect(within(detalle).getByText("Sin cobros registrados.")).toBeInTheDocument();
    // Sin bajas, su costo y su resultado no ocupan lugar.
    expect(within(detalle).queryByText("Costo de las bajas")).toBeNull();
    expect(within(detalle).queryByText("Resultado después de bajas")).toBeNull();
  });

  it("anulados y reemplazados quedan ocultos por defecto; «Mostrar anulados y reemplazados» los trae", () => {
    withDetalle();
    state.pointOperations = [
      COBRO, CORTE_DETALLE,
      { ...CORTE_DETALLE, id: "corte_anulado", status: "anulado", effectiveDate: "2026-11-20", confirmedAt: "2026-11-20T12:00:00.000Z", lines: [], writeOffs: [], saleAllocations: [], writeOffAllocations: [] },
      { ...CORTE_DETALLE, id: "corte_reemplazado", status: "anulado", replacedByCorteId: "corte_nuevo", effectiveDate: "2026-11-27", confirmedAt: "2026-11-27T12:00:00.000Z" },
      { ...CORTE_DETALLE, id: "corte_nuevo", replacesCorteId: "corte_reemplazado", status: "pendiente_de_cobro", effectiveDate: "2026-11-27", confirmedAt: "2026-11-28T12:00:00.000Z" },
    ];
    abrirCortes();
    expect(screen.getByRole("checkbox", { name: "Mostrar anulados y reemplazados" })).not.toBeChecked();
    expect(filas()).toBe(2);
    expect(screen.queryByText("anulado")).toBeNull();
    expect(screen.queryByText("corregido")).toBeNull();

    fireEvent.click(screen.getByRole("checkbox", { name: "Mostrar anulados y reemplazados" }));
    expect(filas()).toBe(4);
    expect(screen.getByText("anulado")).toBeInTheDocument();
    expect(screen.getByText("corregido")).toBeInTheDocument();
    // Un corte anulado conserva consultable el motivo de su corrección.
    expect(screen.getAllByText(/Este corte ya está anulado\./)).toHaveLength(2);
  });

  it("el filtro de anulados no viaja a otra ficha por el historial", async () => {
    withDetalle();
    state.points.push({ id: "store_olivia__vitrina", storeId: "store_olivia", name: "Vitrina plaza", active: true, createdAt: NOW, updatedAt: NOW });
    state.pointOperations.push({ ...CORTE_DETALLE, id: "corte_anulado", status: "anulado", lines: [], writeOffs: [], saleAllocations: [], writeOffAllocations: [] });
    abrirCortes();
    expect(filas()).toBe(1);
    fireEvent.click(screen.getByRole("checkbox", { name: "Mostrar anulados y reemplazados" }));
    expect(filas()).toBe(2);

    window.history.back();
    fireEvent.click(await screen.findByRole("button", { name: /Vitrina plaza/ }));
    fireEvent.click(screen.getByRole("tab", { name: "Cortes" }));
    // La otra ficha, sin cortes, no hereda el filtro.
    expect(screen.getByText("Todavía no hay cortes")).toBeInTheDocument();
    expect(screen.queryByRole("checkbox", { name: "Mostrar anulados y reemplazados" })).toBeNull();
    // Al volver, los anulados vuelven a estar ocultos.
    window.history.back();
    fireEvent.click(await screen.findByRole("button", { name: /Mostrador centro/ }));
    fireEvent.click(screen.getByRole("tab", { name: "Cortes" }));
    while (screen.queryByRole("button", { name: /Cargar más/ })) fireEvent.click(screen.getByRole("button", { name: /Cargar más/ }));
    expect(screen.getByRole("checkbox", { name: "Mostrar anulados y reemplazados" })).not.toBeChecked();
    expect(filas()).toBe(1);
  });

  it("historial por periodo: el selector acota y nombra el mes; sin cortes a la vista lo dice", () => {
    withDetalle();
    state.pointOperations = [
      { ...CORTE_DETALLE, id: "corte_oct", status: "cobrado", effectiveDate: "2026-10-30", confirmedAt: "2026-10-30T12:00:00.000Z" },
      { ...CORTE_DETALLE, id: "corte_nov", status: "anulado", effectiveDate: "2026-11-26", confirmedAt: "2026-11-26T12:00:00.000Z" },
      { ...CORTE_DETALLE, id: "corte_dic", status: "pendiente_de_cobro", effectiveDate: "2026-12-05", confirmedAt: "2026-12-05T12:00:00.000Z" },
    ];
    abrirCortes();
    const selector = screen.getByLabelText("Periodo");
    expect(selector).toHaveValue("");
    expect(within(selector).getAllByRole("option").map((option) => option.textContent)).toEqual([
      "Todos los periodos", "diciembre 2026", "noviembre 2026", "octubre 2026",
    ]);
    // Sin filtro: octubre y diciembre (noviembre sólo tiene un anulado, oculto).
    expect(filas()).toBe(2);

    fireEvent.change(selector, { target: { value: "2026-10" } });
    expect(filas()).toBe(1);
    const octubre = document.getElementById("cut-row-corte_oct") as HTMLElement;
    expect(within(octubre).getByText(/30 oct\.?\s*2026/)).toBeInTheDocument();
    expect(within(octubre).getByText("cobrado")).toBeInTheDocument();
    expect(screen.queryByText(/5 dic\.?\s*2026/)).toBeNull();

    // Un periodo cuyos cortes están ocultos dice por qué no hay nada.
    fireEvent.change(selector, { target: { value: "2026-11" } });
    expect(filas()).toBe(0);
    expect(screen.getByText("No hay cortes con este filtro.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("checkbox", { name: "Mostrar anulados y reemplazados" }));
    expect(screen.queryByText("No hay cortes con este filtro.")).toBeNull();
    expect(filas()).toBe(1);
    fireEvent.change(selector, { target: { value: "" } });
    expect(filas()).toBe(3);
  });
});

// #599 — UX-01 (revisión UX con volumen): la tarea frecuente es «cobrar lo que
// sigue pendiente». Con 36 cortes en un mes y cuatro por cobrar, la operadora
// tenía que recorrer el historial entero y leer 32 veces la misma explicación.
// Una fila = un solo DOM que se recompone por CSS (la medición a 390 y 1280 px
// vive en el recorrido real con volumen; aquí se fija el comportamiento).
describe("#599 UX-01: llegar a los cortes por cobrar sin recorrer el historial", () => {
  const PUNTO = { id: "store_olivia__mostrador", storeId: "store_olivia", name: "Mostrador centro", active: true, commissionRate: 0.2, createdAt: NOW, updatedAt: NOW };
  const PENDING_DAYS = ["01", "08", "16", "26"];
  const corte = (id: string, month: string, day: string, status: "cobrado" | "pendiente_de_cobro" | "anulado", at = "12:00:00.000Z") => ({
    id, storeId: "store_olivia", pointId: PUNTO.id, kind: "corte" as const, status, effectiveDate: `2026-${month}-${day}`,
    commissionRate: 0.58, commissionRateDecimal: "0.58", confirmedBy: "u1", confirmedAt: `2026-${month}-${day}T${at}`,
    lines: [{ productId: "p1", markedPriceCents: 2500, soldQty: 1 }], writeOffs: [], saleAllocations: [], writeOffAllocations: [],
    totals: { grossSaleCents: 2500, commissionCents: 1450, netCents: 1050, soldCostCents: 1000, pendingCostUnits: 0, writeOffCostCents: 0, writeOffPendingUnits: 0, resultCents: 50, remainingUnits: 0 },
  });

  /** Noviembre 2026: 36 cortes (32 cobrados, 4 por cobrar) y un anulado oculto.
   *  Octubre: uno cobrado y uno por cobrar. Diciembre: uno cobrado. */
  function conVolumen() {
    state.points = [PUNTO];
    state.pointEntries = [
      { id: "pe1", storeId: "store_olivia", pointId: PUNTO.id, productId: "p1", productName: "Anillo de latón", entryDate: "2026-10-01",
        quantity: 40, consumedQty: 40, markedPriceCents: 2500, unitCostCents: 1000, createdAt: NOW, updatedAt: NOW } as PointEntry,
    ];
    const dias = Array.from({ length: 28 }, (_, index) => String(index + 1).padStart(2, "0"));
    state.pointOperations = [
      ...dias.map((day) => corte(`corte_${day}`, "11", day, PENDING_DAYS.includes(day) ? "pendiente_de_cobro" : "cobrado")),
      ...dias.slice(0, 8).map((day) => corte(`corte_tarde_${day}`, "11", day, "cobrado", "18:00:00.000Z")),
      corte("corte_anulado", "11", "20", "anulado"),
      corte("corte_octubre", "10", "30", "cobrado"),
      corte("corte_octubre_pendiente", "10", "31", "pendiente_de_cobro"),
      corte("corte_diciembre", "12", "01", "cobrado"),
    ];
  }

  function abrirCortes() {
    mount();
    fireEvent.click(screen.getByText("Mostrador centro"));
    fireEvent.click(screen.getByRole("tab", { name: "Cortes" }));
    while (screen.queryByRole("button", { name: /Cargar más/ })) fireEvent.click(screen.getByRole("button", { name: /Cargar más/ }));
  }
  const filas = () => screen.queryAllByRole("button", { name: "Ver detalle del corte" }).length;
  const cobros = () => screen.queryAllByRole("button", { name: "Registrar cobro" });
  const porCobrar = () => screen.getByRole("button", { name: /^Por cobrar/ });
  const periodo = () => screen.getByLabelText("Periodo");
  const idsVisibles = () => [...document.querySelectorAll("tbody tr[id^='cut-row-']")].map((row) => row.id.replace(/^cut-row-/, ""));
  const elegirPeriodo = (value: string) => {
    fireEvent.change(periodo(), { target: { value } });
    while (screen.queryByRole("button", { name: /Cargar más/ })) fireEvent.click(screen.getByRole("button", { name: /Cargar más/ }));
  };

  it("«Por cobrar» deja sólo los pendientes, dice cuántos son y conserva el periodo elegido", () => {
    conVolumen();
    abrirCortes();
    // Todos los periodos: 36 de noviembre + 2 de octubre + 1 de diciembre (el anulado, oculto).
    expect(filas()).toBe(39);
    expect(porCobrar()).toHaveTextContent("Por cobrar (5)");
    expect(porCobrar()).toHaveAttribute("aria-pressed", "false");
    expect(cobros()).toHaveLength(5);

    elegirPeriodo("2026-11");
    expect(filas()).toBe(36);
    expect(cobros()).toHaveLength(4);
    // La cuenta sigue al periodo: en noviembre quedan cuatro.
    expect(porCobrar()).toHaveTextContent("Por cobrar (4)");

    fireEvent.click(porCobrar());
    expect(filas()).toBe(4);
    expect(cobros()).toHaveLength(4);
    // El periodo elegido se conserva.
    expect(periodo()).toHaveValue("2026-11");
    expect(porCobrar()).toHaveAttribute("aria-pressed", "true");
    expect(idsVisibles()).toEqual(["corte_26", "corte_16", "corte_08", "corte_01"]);

    // Otra pulsación vuelve a todos los del periodo.
    fireEvent.click(porCobrar());
    expect(filas()).toBe(36);
    expect(porCobrar()).toHaveAttribute("aria-pressed", "false");
    expect(periodo()).toHaveValue("2026-11");

    // El pendiente de otro mes aparece cuando el periodo lo incluye.
    elegirPeriodo("2026-10");
    expect(filas()).toBe(2);
    expect(porCobrar()).toHaveTextContent("Por cobrar (1)");
    fireEvent.click(porCobrar());
    expect(idsVisibles()).toEqual(["corte_octubre_pendiente"]);
  });

  it("anulados y reemplazados siguen ocultos con «Por cobrar», también con la casilla de anulados", () => {
    conVolumen();
    abrirCortes();
    elegirPeriodo("2026-11");
    fireEvent.click(porCobrar());
    expect(idsVisibles()).toEqual(["corte_26", "corte_16", "corte_08", "corte_01"]);
    expect(screen.queryByText("anulado")).toBeNull();
    expect(screen.queryByText("corregido")).toBeNull();
    expect(screen.queryByText(/Este corte ya está anulado/)).toBeNull();
    // La casilla de anulados no fabrica pendientes ni cuela el anulado.
    fireEvent.click(screen.getByRole("checkbox", { name: "Mostrar anulados y reemplazados" }));
    expect(idsVisibles()).toEqual(["corte_26", "corte_16", "corte_08", "corte_01"]);
    expect(screen.queryByText(/Este corte ya está anulado/)).toBeNull();
  });

  it("un periodo sin nada por cobrar lo dice; al quitar «Por cobrar» vuelve su historial", () => {
    conVolumen();
    abrirCortes();
    elegirPeriodo("2026-12");
    expect(filas()).toBe(1);
    expect(porCobrar()).toHaveTextContent("Por cobrar (0)");
    fireEvent.click(porCobrar());
    expect(filas()).toBe(0);
    expect(screen.getByText("No hay cortes por cobrar en este periodo.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("checkbox", { name: "Mostrar anulados y reemplazados" }));
    expect(screen.getByText("No hay cortes por cobrar en este periodo.")).toBeInTheDocument();
    fireEvent.click(porCobrar());
    expect(filas()).toBe(1);
    expect(screen.queryByText(/No hay cortes por cobrar/)).toBeNull();
    // «Todos los periodos» con «Por cobrar»: los cinco pendientes del punto.
    elegirPeriodo("");
    fireEvent.click(porCobrar());
    expect(filas()).toBe(5);
  });

  it("volver del detalle conserva «Por cobrar», el periodo y la misma lista (cerrar y Escape)", async () => {
    conVolumen();
    abrirCortes();
    elegirPeriodo("2026-11");
    fireEvent.click(porCobrar());
    const antes = idsVisibles();
    expect(antes).toEqual(["corte_26", "corte_16", "corte_08", "corte_01"]);

    fireEvent.click(screen.getAllByRole("button", { name: "Ver detalle del corte" })[3]);
    const detalle = screen.getByRole("dialog", { name: "Detalle del corte" });
    expect(within(detalle).getByText(/1 nov\.?\s*2026 · por cobrar/)).toBeInTheDocument();
    fireEvent.click(within(detalle).getByRole("button", { name: "Cerrar" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(porCobrar()).toHaveAttribute("aria-pressed", "true");
    expect(periodo()).toHaveValue("2026-11");
    expect(idsVisibles()).toEqual(antes);

    fireEvent.click(screen.getAllByRole("button", { name: "Ver detalle del corte" })[0]);
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(porCobrar()).toHaveAttribute("aria-pressed", "true");
    expect(periodo()).toHaveValue("2026-11");
    expect(idsVisibles()).toEqual(antes);
    expect(filas()).toBe(4);
  });

  it("las filas cobradas no repiten «ya tiene su cobro registrado»: lo dice su estado y no ofrecen cobrar", () => {
    conVolumen();
    abrirCortes();
    elegirPeriodo("2026-11");
    expect(filas()).toBe(36);
    // 32 filas cobradas: ni una sola explicación repetida.
    expect(screen.queryByText(/cobro registrado/i)).toBeNull();
    expect(screen.getAllByText("cobrado")).toHaveLength(32);
    // Sólo las cuatro pendientes ofrecen el cobro, y son justamente esas.
    expect(cobros()).toHaveLength(4);
    for (const boton of cobros()) {
      const fila = boton.closest("tr");
      expect(fila?.textContent).toContain("por cobrar");
      expect(fila?.textContent).not.toContain("cobrado");
    }
    for (const fila of screen.getAllByText("cobrado")) {
      const row = fila.closest("tr") as HTMLElement;
      expect(within(row).queryByRole("button", { name: "Registrar cobro" })).toBeNull();
      expect(row.textContent).not.toMatch(/cobro registrado/i);
      // Ni corregir ni anular: un corte cobrado no se reescribe, y no hace falta decirlo en cada fila.
      expect(within(row).queryByRole("button", { name: "Corregir corte" })).toBeNull();
    }
  });

  it("una fila: fecha, estado, piezas, venta, comisión, neto y acciones en celdas propias, bajo encabezados de columna", () => {
    conVolumen();
    abrirCortes();
    elegirPeriodo("2026-11");
    const tabla = screen.getByRole("table", { name: "Cortes del punto" });
    expect(within(tabla).getAllByRole("columnheader").map((celda) => celda.textContent)).toEqual([
      "Fecha", "Estado", "Piezas", "Venta", "Comisión", "Neto", "Acciones",
    ]);
    const pendiente = within(document.getElementById("cut-row-corte_26") as HTMLElement);
    expect(pendiente.getAllByRole("cell").map((celda) => celda.textContent)).toEqual([
      expect.stringContaining("26 nov 2026"), "por cobrar", "1 pieza · 1 Perfume Chanel Chance 100 ml", "Venta $25.00", "Comisión $14.50", "neto $10.50",
      "Registrar cobroVer detalle del corteCorregir corte (sólo reducir)Anular corte",
    ]);
    const cobrada = within(document.getElementById("cut-row-corte_27") as HTMLElement);
    expect(cobrada.getAllByRole("cell").map((celda) => celda.textContent)).toEqual([
      expect.stringContaining("27 nov 2026"), "cobrado", "1 pieza · 1 Perfume Chanel Chance 100 ml", "Venta $25.00", "Comisión $14.50", "neto $10.50", "Ver detalle del corte",
    ]);
  });

  it("el motivo de un corte anulado sí queda consultable cuando se pide ver los anulados", () => {
    conVolumen();
    state.pointOperations.push({
      id: "corr_anulado", storeId: "store_olivia", pointId: PUNTO.id, kind: "correccion", intentionId: "i", corteId: "corte_anulado",
      newCorteId: "corte_otro", motive: "Estaba duplicado", confirmedBy: "u1", confirmedAt: "2026-11-20T13:00:00.000Z",
    } as PointOperation);
    abrirCortes();
    elegirPeriodo("2026-11");
    expect(screen.queryByText(/Este corte ya está anulado/)).toBeNull();
    fireEvent.click(screen.getByRole("checkbox", { name: "Mostrar anulados y reemplazados" }));
    expect(screen.getByText("Este corte ya está anulado. Motivo: Estaba duplicado")).toBeInTheDocument();
  });

  it("un corte por cobrar de un mes con cierre autorizado conserva su cobro y explica una vez por qué no se corrige", async () => {
    conVolumen();
    mocks.closes = [{ period: "2026-10" }];
    abrirCortes();
    elegirPeriodo("2026-10");
    expect(filas()).toBe(2);
    // Octubre cerrado: no se corrige ni se anula, pero sí se cobra.
    await screen.findByText(/cierre autorizado/i);
    expect(screen.queryByRole("button", { name: "Corregir corte" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Anular corte" })).toBeNull();
    expect(screen.getByRole("button", { name: "Registrar cobro" })).toBeInTheDocument();
    // La explicación del cierre va una sola vez, en la fila por cobrar; la cobrada no la repite.
    expect(screen.getAllByText(/cierre autorizado/i)).toHaveLength(1);
    expect(screen.queryByText(/cobro registrado/i)).toBeNull();
    fireEvent.click(porCobrar());
    expect(idsVisibles()).toEqual(["corte_octubre_pendiente"]);
    // Noviembre sigue abierto: sus pendientes sí se corrigen y se anulan.
    elegirPeriodo("2026-11");
    expect(screen.getAllByRole("button", { name: "Anular corte" })).toHaveLength(4);
  });

  it("«Por cobrar» no viaja a otra ficha por el historial", async () => {
    conVolumen();
    state.points.push({ id: "store_olivia__vitrina", storeId: "store_olivia", name: "Vitrina plaza", active: true, createdAt: NOW, updatedAt: NOW });
    abrirCortes();
    elegirPeriodo("2026-11");
    fireEvent.click(porCobrar());
    expect(filas()).toBe(4);

    window.history.back();
    fireEvent.click(await screen.findByRole("button", { name: /Vitrina plaza/ }));
    fireEvent.click(screen.getByRole("tab", { name: "Cortes" }));
    expect(screen.getByText("Todavía no hay cortes")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Por cobrar/ })).toBeNull();

    window.history.back();
    fireEvent.click(await screen.findByRole("button", { name: /Mostrador centro/ }));
    fireEvent.click(screen.getByRole("tab", { name: "Cortes" }));
    while (screen.queryByRole("button", { name: /Cargar más/ })) fireEvent.click(screen.getByRole("button", { name: /Cargar más/ }));
    // La otra ficha no hereda el filtro: al volver, todos los cortes.
    expect(porCobrar()).toHaveAttribute("aria-pressed", "false");
    expect(periodo()).toHaveValue("");
    expect(filas()).toBe(39);
  });
});

it("separa el inventario, los cortes y los exhibidores en la ficha", () => {
  state.points = [{ id: "store_olivia__centro", storeId: "store_olivia", name: "Centro", active: true, createdAt: NOW, updatedAt: NOW }];
  mount();
  fireEvent.click(screen.getByText("Centro"));
  expect(screen.getByRole("tab", { name: "Inventario", selected: true })).toBeInTheDocument();
  expect(screen.getByText("Este punto todavía no tiene mercancía")).toBeInTheDocument();
  const inventario = screen.getByText("Este punto todavía no tiene mercancía");
  fireEvent.click(screen.getByRole("tab", { name: "Cortes" }));
  expect(screen.getByText("Todavía no hay cortes")).toBeInTheDocument();
  // El inventario sigue montado (su selección es la única captura), pero oculto.
  expect(inventario.closest("[hidden]")).not.toBeNull();
  fireEvent.click(screen.getByRole("tab", { name: "Exhibidores" }));
  expect(screen.getByText(/todavía no tiene exhibidores/i)).toBeInTheDocument();
  expect(screen.queryByText("Todavía no hay cortes")).toBeNull();
  expect(inventario.closest("[hidden]")).not.toBeNull();
});

it("confirma un corte desde los productos seleccionados sin volver a capturarlos", async () => {
  const point = { id: "store_olivia__centro", storeId: "store_olivia", name: "Centro", active: true, commissionRate: 0, createdAt: NOW, updatedAt: NOW };
  state.points = [point];
  state.pointEntries = [{
    id: "pe-selected", storeId: point.storeId, pointId: point.id, productId: "p1", productName: "Perfume",
    entryDate: "2026-11-01", quantity: 3, consumedQty: 0, markedPriceCents: 10000, createdAt: NOW, updatedAt: NOW,
  }];
  mount();
  fireEvent.click(screen.getByText("Centro"));
  fireEvent.click(screen.getByLabelText("Seleccionar Perfume"));
  fireEvent.click(screen.getByRole("button", { name: "Registrar corte" }));
  const confirmation = screen.getByRole("dialog", { name: "Registrar corte" });
  expect(within(confirmation).getByText("Perfume")).toBeInTheDocument();
  expect(within(confirmation).queryByLabelText("Vendidas")).toBeNull();
  fireEvent.click(within(confirmation).getByRole("button", { name: "Confirmar corte" }));
  await screen.findByText(/Corte registrado/i);
  expect(mocks.registerPointCut).toHaveBeenCalledWith(expect.objectContaining({
    commissionRate: 0, lines: [{ productId: "p1", markedPriceCents: 10000, soldQty: 1 }],
  }));
  expect(screen.getByLabelText("Seleccionar Perfume")).not.toBeChecked();
});

describe("#597/#598: la selección del inventario es la única captura", () => {
  const point = { id: "store_olivia__centro", storeId: "store_olivia", name: "Centro", active: true, commissionRate: 0.2, createdAt: NOW, updatedAt: NOW };
  const FILA = "Perfume · Ámbar";
  function entry(id: string, extra: Partial<PointEntry> = {}): PointEntry {
    return {
      id,
      storeId: point.storeId,
      pointId: point.id,
      productId: "p1",
      productName: "Perfume",
      variantId: "v_amber",
      variantColor: "Ámbar",
      entryDate: "2026-11-01",
      quantity: 5,
      consumedQty: 0,
      markedPriceCents: 10000,
      unitCostCents: 4000,
      createdAt: NOW,
      updatedAt: NOW,
      ...extra,
    } as PointEntry;
  }
  beforeEach(() => {
    state.points = [point];
    state.pointEntries = [entry("pe-a")];
    state.pointOperations = [];
    state.pointExhibitors = [];
    vi.clearAllMocks();
  });

  it("«Vendidas» lleva al corte y, al volver a Inventario, la selección y sus cantidades siguen ahí", async () => {
    state.pointEntries = [entry("pe-a", { consumedQty: 1 })];
    state.pointOperations = [{
      id: "corte_previo",
      storeId: point.storeId,
      pointId: point.id,
      kind: "corte",
      effectiveDate: "2026-11-20",
      confirmedAt: "2026-11-20T12:00:00.000Z",
      status: "pendiente_de_cobro",
      lines: [{ productId: "p1", variantId: "v_amber", markedPriceCents: 10000, soldQty: 1 }],
      totals: { netCents: 8000 },
    }] as never;
    mount();
    fireEvent.click(screen.getByText("Centro"));
    fireEvent.click(screen.getByRole("checkbox", { name: `Seleccionar ${FILA}` }));
    fireEvent.change(screen.getAllByLabelText(`Piezas de ${FILA}`)[0], { target: { value: "3" } });
    fireEvent.click(screen.getAllByRole("button", { name: "1 vendida" })[0]);

    // El enlace abre Cortes con el foco en el registro que vendió esa pieza.
    await waitFor(() => expect(document.getElementById("cut-row-corte_previo")).toHaveFocus());
    expect(screen.queryByRole("checkbox", { name: `Seleccionar ${FILA}` })).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: "Inventario" }));

    expect(await screen.findByRole("checkbox", { name: `Seleccionar ${FILA}` })).toBeChecked();
    expect(screen.getAllByLabelText(`Piezas de ${FILA}`)[0]).toHaveValue("3");
    expect(screen.getByText(/1 producto · 3 piezas/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Registrar corte" })).toBeEnabled();
    expect(mocks.registerPointCut).not.toHaveBeenCalled();
  });
  function marcarPiezas(cantidad: string) {
    fireEvent.click(screen.getByRole("checkbox", { name: `Seleccionar ${FILA}` }));
    fireEvent.change(screen.getAllByLabelText(`Piezas de ${FILA}`)[0], { target: { value: cantidad } });
  }
  /** Como una respuesta perdida: el SDK sólo conoce su código, sin razón del servidor. */
  const respuestaPerdida = () => Object.assign(new Error("internal [0]"), { code: "functions/internal" });
  const rechazoDelServidor = (mensaje: string) =>
    Object.assign(new Error(`${mensaje} [400]`), { code: "functions/failed-precondition" });
  /** El inventario llega por el listener de Firestore: aquí se vuelve a pintar la ficha. */
  function repintar() {
    fireEvent.click(screen.getByRole("tab", { name: "Cortes" }));
    fireEvent.click(screen.getByRole("tab", { name: "Inventario" }));
  }

  it("a la venta y a la baja viajan las asignaciones revisadas, con las observaciones recortadas", async () => {
    state.pointEntries = [entry("pe-a", { quantity: 3, entryDate: "2026-11-01" }), entry("pe-b", { quantity: 3, entryDate: "2026-11-05" })];
    mocks.registerPointCut.mockResolvedValue({ registered: true, totals: { netCents: 16000 } });
    mount();
    fireEvent.click(screen.getByText("Centro"));
    marcarPiezas("4");
    fireEvent.click(screen.getAllByRole("button", { name: "Detalles" })[0]);
    fireEvent.change(screen.getAllByLabelText("Piezas de baja")[0], { target: { value: "1" } });
    fireEvent.change(screen.getAllByLabelText("Motivo de la baja")[0], { target: { value: "Rota en vitrina" } });
    fireEvent.click(screen.getByRole("button", { name: "Registrar corte" }));
    const dialogo = screen.getByRole("dialog", { name: "Registrar corte" });
    fireEvent.change(within(dialogo).getByLabelText("Observaciones"), { target: { value: "  Venta de cierre  " } });
    fireEvent.click(within(dialogo).getByRole("button", { name: "Confirmar corte" }));
    await screen.findByText(/Corte registrado/i);

    // La venta toma lo más antiguo primero; la baja, lo que queda después.
    expect(mocks.registerPointCut).toHaveBeenCalledTimes(1);
    expect(mocks.registerPointCut.mock.calls[0][0]).toMatchObject({
      observations: "Venta de cierre",
      lines: [{ productId: "p1", variantId: "v_amber", markedPriceCents: 10000, soldQty: 4 }],
      writeOffs: [{ productId: "p1", variantId: "v_amber", markedPriceCents: 10000, qty: 1, reason: "Rota en vitrina" }],
      expectedSaleAllocations: [{ lineIndex: 0, allocations: [{ entryId: "pe-a", quantity: 3 }, { entryId: "pe-b", quantity: 1 }] }],
      expectedWriteOffAllocations: [{ lineIndex: 0, allocations: [{ entryId: "pe-b", quantity: 1 }] }],
    });
  });

  it("al retiro viajan las asignaciones revisadas de las entregas", async () => {
    state.pointEntries = [entry("pe-a", { quantity: 3, entryDate: "2026-11-01" }), entry("pe-b", { quantity: 3, entryDate: "2026-11-05" })];
    mocks.withdrawFromPoint.mockResolvedValue({ withdrawn: true, units: 4 });
    mount();
    fireEvent.click(screen.getByText("Centro"));
    marcarPiezas("4");
    fireEvent.click(screen.getByRole("button", { name: "Retirar al almacén" }));
    fireEvent.click(within(screen.getByRole("dialog", { name: "Retirar al almacén" })).getByRole("button", { name: "Confirmar retiro" }));
    await screen.findByText(/Retiro: 4 piezas/i);

    expect(mocks.withdrawFromPoint.mock.calls[0][0]).toMatchObject({
      lines: [{ productId: "p1", variantId: "v_amber", qty: 4 }],
      expectedAllocations: [{ entryId: "pe-a", quantity: 3 }, { entryId: "pe-b", quantity: 1 }],
    });
  });

  it("un corte conserva la entrada FIFO revisada y solo cambia tras pedir revisar el inventario actual", async () => {
    state.pointEntries = [
      entry("pe-first", { quantity: 2, entryDate: "2026-11-01" }),
      entry("pe-second", { quantity: 2, entryDate: "2026-11-05" }),
    ];
    mocks.registerPointCut.mockResolvedValueOnce({ registered: true, totals: { netCents: 16000 } });
    mount();
    fireEvent.click(screen.getByText("Centro"));
    marcarPiezas("2");
    fireEvent.click(screen.getByRole("button", { name: "Registrar corte" }));
    const dialog = screen.getByRole("dialog", { name: "Registrar corte" });

    // La primera entrega desaparece mientras el diálogo está abierto; no se
    // debe reemplazar en silencio por la segunda, aunque tenga el mismo precio.
    state.pointEntries = [
      entry("pe-first", { quantity: 2, consumedQty: 2, entryDate: "2026-11-01" }),
      entry("pe-second", { quantity: 2, entryDate: "2026-11-05" }),
    ];
    repintar();
    expect(within(dialog).getByRole("alert")).toHaveTextContent("La asignación que revisaste ya no está disponible");
    expect(within(dialog).getByRole("button", { name: "Confirmar corte" })).toBeDisabled();
    expect(mocks.registerPointCut).not.toHaveBeenCalled();

    fireEvent.click(within(dialog).getByRole("button", { name: "Revisar inventario actual" }));
    expect(within(dialog).getByRole("status")).toHaveTextContent("Inventario actualizado. Revisa de nuevo las piezas y el importe antes de confirmar.");
    fireEvent.click(within(dialog).getByRole("button", { name: "Confirmar corte" }));
    await screen.findByText(/Corte registrado/i);
    expect(mocks.registerPointCut.mock.calls[0][0].expectedSaleAllocations).toEqual([
      { lineIndex: 0, allocations: [{ entryId: "pe-second", quantity: 2 }] },
    ]);
  });

  it("tras una respuesta perdida, el reintento revisa las mismas entradas aunque el inventario cambie", async () => {
    state.pointEntries = [entry("pe-a", { quantity: 3, entryDate: "2026-11-01" }), entry("pe-b", { quantity: 3, entryDate: "2026-11-05" })];
    mocks.registerPointCut.mockRejectedValueOnce(respuestaPerdida());
    mount();
    fireEvent.click(screen.getByText("Centro"));
    marcarPiezas("4"); // lo más antiguo primero: 3 de la primera entrega y 1 de la segunda
    fireEvent.click(screen.getByRole("button", { name: "Registrar corte" }));
    fireEvent.click(within(screen.getByRole("dialog", { name: "Registrar corte" })).getByRole("button", { name: "Confirmar corte" }));
    await waitFor(() => expect(mocks.registerPointCut).toHaveBeenCalledTimes(1));
    const primera = mocks.registerPointCut.mock.calls[0][0];
    expect(primera.expectedSaleAllocations).toEqual([{ lineIndex: 0, allocations: [{ entryId: "pe-a", quantity: 3 }, { entryId: "pe-b", quantity: 1 }] }]);

    // Mientras tanto llegó una entrega más antigua: el FIFO de ahora sería distinto.
    state.pointEntries = [entry("pe-0", { quantity: 5, entryDate: "2026-10-01" }), ...state.pointEntries];
    fireEvent.click(within(screen.getByRole("dialog", { name: "Registrar corte" })).getByRole("button", { name: "Volver a selección" }));
    fireEvent.click(screen.getByRole("button", { name: "Registrar corte" }));
    const reabierto = screen.getByRole("dialog", { name: "Registrar corte" });
    expect(within(reabierto).getByText("4 × $100.00")).toBeInTheDocument();
    mocks.registerPointCut.mockResolvedValueOnce({ registered: false, alreadyRegistered: true, totals: { netCents: 32000 } });
    fireEvent.click(within(reabierto).getByRole("button", { name: "Confirmar corte" }));
    await screen.findByText(/ya estaba registrado/i);
    // El reintento lleva lo que la operadora revisó, no el FIFO nuevo.
    expect(mocks.registerPointCut.mock.calls[1][0]).toMatchObject({
      intentId: primera.intentId,
      lines: primera.lines,
      expectedSaleAllocations: primera.expectedSaleAllocations,
    });
  });

  // #605 (H1, dictamen de código sobre 92cb6e20): descartar una captura con
  // resultado desconocido ya no retira el intento — la captura siguiente lo
  // reutiliza para que el servidor deduplique (already-registered o
  // intentMismatch) y nunca aplique dos veces. Los intentos con resultado
  // CONOCIDO (rechazo del servidor, ya reconciliado) sí se retiran al
  // descartar.
  it("corte: desmarcar la última fila seleccionada conserva el intento de un resultado desconocido", async () => {
    mocks.registerPointCut.mockRejectedValueOnce(respuestaPerdida());
    mount();
    fireEvent.click(screen.getByText("Centro"));
    marcarPiezas("2");
    fireEvent.click(screen.getByRole("button", { name: "Registrar corte" }));
    fireEvent.click(within(screen.getByRole("dialog", { name: "Registrar corte" })).getByRole("button", { name: "Confirmar corte" }));
    await waitFor(() => expect(mocks.registerPointCut).toHaveBeenCalledTimes(1));
    const primera = mocks.registerPointCut.mock.calls[0][0];
    fireEvent.click(within(screen.getByRole("dialog", { name: "Registrar corte" })).getByRole("button", { name: "Volver a selección" }));

    fireEvent.click(screen.getByRole("checkbox", { name: `Seleccionar ${FILA}` }));
    expect(screen.queryByRole("button", { name: "Registrar corte" })).toBeNull();
    marcarPiezas("2");
    fireEvent.click(screen.getByRole("button", { name: "Registrar corte" }));
    fireEvent.click(within(screen.getByRole("dialog", { name: "Registrar corte" })).getByRole("button", { name: "Confirmar corte" }));
    await waitFor(() => expect(mocks.registerPointCut).toHaveBeenCalledTimes(2));
    expect(mocks.registerPointCut.mock.calls[1][0].intentId).toBe(primera.intentId);
  });

  it("vaciar la selección con la casilla de cabecera conserva el intento de un resultado desconocido", async () => {
    mocks.registerPointCut.mockRejectedValueOnce(respuestaPerdida());
    mount();
    fireEvent.click(screen.getByText("Centro"));
    marcarPiezas("2");
    fireEvent.click(screen.getByRole("button", { name: "Registrar corte" }));
    fireEvent.click(within(screen.getByRole("dialog", { name: "Registrar corte" })).getByRole("button", { name: "Confirmar corte" }));
    await waitFor(() => expect(mocks.registerPointCut).toHaveBeenCalledTimes(1));
    const primera = mocks.registerPointCut.mock.calls[0][0];
    fireEvent.click(within(screen.getByRole("dialog", { name: "Registrar corte" })).getByRole("button", { name: "Volver a selección" }));

    // La casilla de cabecera de móvil desmarca todas las filas visibles: la selección queda vacía.
    fireEvent.click(screen.getByLabelText("Seleccionar filas visibles"));
    expect(screen.getByRole("checkbox", { name: `Seleccionar ${FILA}` })).not.toBeChecked();
    expect(screen.queryByRole("button", { name: "Registrar corte" })).toBeNull();
    marcarPiezas("2");
    fireEvent.click(screen.getByRole("button", { name: "Registrar corte" }));
    fireEvent.click(within(screen.getByRole("dialog", { name: "Registrar corte" })).getByRole("button", { name: "Confirmar corte" }));
    await waitFor(() => expect(mocks.registerPointCut).toHaveBeenCalledTimes(2));
    expect(mocks.registerPointCut.mock.calls[1][0].intentId).toBe(primera.intentId);
  });

  it("retiro: «Cancelar operación» y desmarcar la última fila conservan el intento desconocido; un retiro confirmado retira el intento", async () => {
    mocks.withdrawFromPoint.mockRejectedValueOnce(respuestaPerdida());
    mount();
    fireEvent.click(screen.getByText("Centro"));
    marcarPiezas("2");
    fireEvent.click(screen.getByRole("button", { name: "Retirar al almacén" }));
    fireEvent.click(within(screen.getByRole("dialog", { name: "Retirar al almacén" })).getByRole("button", { name: "Confirmar retiro" }));
    await waitFor(() => expect(mocks.withdrawFromPoint).toHaveBeenCalledTimes(1));
    const primera = mocks.withdrawFromPoint.mock.calls[0][0];
    fireEvent.click(within(screen.getByRole("dialog", { name: "Retirar al almacén" })).getByRole("button", { name: "Cancelar operación" }));

    marcarPiezas("2");
    fireEvent.click(screen.getByRole("button", { name: "Retirar al almacén" }));
    mocks.withdrawFromPoint.mockRejectedValueOnce(respuestaPerdida());
    fireEvent.click(within(screen.getByRole("dialog", { name: "Retirar al almacén" })).getByRole("button", { name: "Confirmar retiro" }));
    await waitFor(() => expect(mocks.withdrawFromPoint).toHaveBeenCalledTimes(2));
    const segunda = mocks.withdrawFromPoint.mock.calls[1][0];
    expect(segunda.intentId).toBe(primera.intentId);
    fireEvent.click(within(screen.getByRole("dialog", { name: "Retirar al almacén" })).getByRole("button", { name: "Volver a selección" }));

    fireEvent.click(screen.getByRole("checkbox", { name: `Seleccionar ${FILA}` })); // desmarcar la última fila
    marcarPiezas("2");
    fireEvent.click(screen.getByRole("button", { name: "Retirar al almacén" }));
    mocks.withdrawFromPoint.mockResolvedValueOnce({ withdrawn: true, units: 2 });
    fireEvent.click(within(screen.getByRole("dialog", { name: "Retirar al almacén" })).getByRole("button", { name: "Confirmar retiro" }));
    await screen.findByText(/Retiro: 2 piezas/i);
    const tercera = mocks.withdrawFromPoint.mock.calls[2][0];
    expect(tercera.intentId).toBe(segunda.intentId);

    // Un retiro confirmado retira el intento: la siguiente captura es otra operación.
    state.pointEntries = [entry("pe-c"), entry("pe-d", { quantity: 3 })];
    marcarPiezas("1");
    fireEvent.click(screen.getByRole("button", { name: "Retirar al almacén" }));
    fireEvent.click(within(screen.getByRole("dialog", { name: "Retirar al almacén" })).getByRole("button", { name: "Confirmar retiro" }));
    await waitFor(() => expect(mocks.withdrawFromPoint).toHaveBeenCalledTimes(4));
    expect(mocks.withdrawFromPoint.mock.calls[3][0].intentId).not.toBe(tercera.intentId);
  });

  it("la confirmación nombra la pieza de cada baja y la tasa aplicada del resumen", async () => {
    state.pointEntries = [
      entry("pe-amber"),
      entry("pe-rose", { productId: "p2", productName: "Broche", variantId: "v_rose", variantColor: "Rosa" }),
    ];
    mount();
    fireEvent.click(screen.getByText("Centro"));
    for (const fila of [FILA, "Broche · Rosa"]) fireEvent.click(screen.getByRole("checkbox", { name: `Seleccionar ${fila}` }));
    // Escritorio y móvil renderizan cada fila: se abren todos los detalles.
    while (screen.queryAllByRole("button", { name: "Detalles" }).length > 0) {
      fireEvent.click(screen.getAllByRole("button", { name: "Detalles" })[0]);
    }
    for (const field of screen.getAllByLabelText("Piezas de baja")) fireEvent.change(field, { target: { value: "1" } });
    for (const field of screen.getAllByLabelText("Motivo de la baja")) fireEvent.change(field, { target: { value: "Dañada" } });
    fireEvent.click(screen.getByRole("button", { name: "Registrar corte" }));
    const dialogo = screen.getByRole("dialog", { name: "Registrar corte" });
    expect(within(dialogo).getByText("Baja · Perfume · Ámbar · 1 pieza · Dañada")).toBeInTheDocument();
    expect(within(dialogo).getByText("Baja · Broche · Rosa · 1 pieza · Dañada")).toBeInTheDocument();
    // La tasa aplicada se lee en el resumen, también con decimales.
    expect(within(dialogo).getByText("Comisión (20%)")).toBeInTheDocument();
    fireEvent.change(within(dialogo).getByLabelText("Comisión (%)"), { target: { value: "12.5" } });
    expect(within(dialogo).getByText("Comisión (12.5%)")).toBeInTheDocument();
  });

  it("reabrir el diálogo de la misma selección conserva intención, fecha, comisión y observaciones; el reintento no duplica", async () => {
    mocks.registerPointCut.mockRejectedValueOnce(respuestaPerdida());
    mount();
    fireEvent.click(screen.getByText("Centro"));
    marcarPiezas("2");
    fireEvent.click(screen.getByRole("button", { name: "Registrar corte" }));
    let dialogo = screen.getByRole("dialog", { name: "Registrar corte" });
    fireEvent.change(within(dialogo).getByLabelText("Fecha efectiva"), { target: { value: "2026-11-15" } });
    fireEvent.change(within(dialogo).getByLabelText("Comisión (%)"), { target: { value: "25" } });
    fireEvent.change(within(dialogo).getByLabelText("Observaciones"), { target: { value: "Cliente recogió en la tarde" } });
    fireEvent.click(within(dialogo).getByRole("button", { name: "Confirmar corte" }));
    await waitFor(() => expect(mocks.registerPointCut).toHaveBeenCalledTimes(1));
    const primera = mocks.registerPointCut.mock.calls[0][0];
    expect(primera).toMatchObject({ effectiveDate: "2026-11-15", commissionRate: 0.25, observations: "Cliente recogió en la tarde" });
    // Sin razón del servidor se lee el texto propio, nunca el nombre técnico del código.
    expect(await within(dialogo).findByRole("alert")).toHaveTextContent("No se pudo registrar el corte. Intenta de nuevo.");

    // «Volver a selección» y reabrir la MISMA operación: nada se reinicia.
    fireEvent.click(within(dialogo).getByRole("button", { name: "Volver a selección" }));
    fireEvent.click(screen.getByRole("button", { name: "Registrar corte" }));
    dialogo = screen.getByRole("dialog", { name: "Registrar corte" });
    expect(within(dialogo).getByLabelText("Fecha efectiva")).toHaveValue("2026-11-15");
    expect(within(dialogo).getByLabelText("Comisión (%)")).toHaveValue("25");
    expect(within(dialogo).getByLabelText("Observaciones")).toHaveValue("Cliente recogió en la tarde");
    mocks.registerPointCut.mockResolvedValueOnce({ registered: false, alreadyRegistered: true, totals: { netCents: 7500 } });
    fireEvent.click(within(dialogo).getByRole("button", { name: "Confirmar corte" }));

    await screen.findByText(/ya estaba registrado/i);
    expect(mocks.registerPointCut).toHaveBeenCalledTimes(2);
    const segunda = mocks.registerPointCut.mock.calls[1][0];
    expect(segunda.intentId).toBe(primera.intentId);
    expect(segunda).toMatchObject({
      effectiveDate: "2026-11-15",
      commissionRate: 0.25,
      observations: "Cliente recogió en la tarde",
      lines: primera.lines,
      expectedSaleAllocations: primera.expectedSaleAllocations,
    });
    // Resultado confirmado: el intento se retira y la selección se limpia.
    expect(await screen.findByRole("checkbox", { name: `Seleccionar ${FILA}` })).not.toBeChecked();
  });

  // #605 (H1): la captura que sigue a un descarte con resultado desconocido
  // reutiliza la MISMA intención — el servidor deduplica por ella.
  it("la captura que sigue a «Cancelar operación» reutiliza la intención del resultado desconocido", async () => {
    mocks.registerPointCut.mockRejectedValueOnce(respuestaPerdida());
    mount();
    fireEvent.click(screen.getByText("Centro"));
    marcarPiezas("2");
    fireEvent.click(screen.getByRole("button", { name: "Registrar corte" }));
    fireEvent.click(within(screen.getByRole("dialog", { name: "Registrar corte" })).getByRole("button", { name: "Confirmar corte" }));
    await waitFor(() => expect(mocks.registerPointCut).toHaveBeenCalledTimes(1));
    const primera = mocks.registerPointCut.mock.calls[0][0];

    fireEvent.click(within(screen.getByRole("dialog", { name: "Registrar corte" })).getByRole("button", { name: "Cancelar operación" }));
    expect(screen.queryByRole("dialog", { name: "Registrar corte" })).toBeNull();
    expect(screen.getByRole("checkbox", { name: `Seleccionar ${FILA}` })).not.toBeChecked();
    marcarPiezas("2");
    fireEvent.click(screen.getByRole("button", { name: "Registrar corte" }));
    expect(within(screen.getByRole("dialog", { name: "Registrar corte" })).getByLabelText("Fecha efectiva")).toHaveValue(todayIso());
    mocks.registerPointCut.mockResolvedValueOnce({ registered: true, totals: { netCents: 16000 } });
    fireEvent.click(within(screen.getByRole("dialog", { name: "Registrar corte" })).getByRole("button", { name: "Confirmar corte" }));
    await screen.findByText(/Corte registrado/i);
    expect(mocks.registerPointCut.mock.calls[1][0].intentId).toBe(primera.intentId);
  });

  it("«Limpiar» conserva la intención del resultado desconocido para la captura que sigue", async () => {
    mocks.registerPointCut.mockRejectedValueOnce(respuestaPerdida());
    mount();
    fireEvent.click(screen.getByText("Centro"));
    marcarPiezas("2");
    fireEvent.click(screen.getByRole("button", { name: "Registrar corte" }));
    fireEvent.click(within(screen.getByRole("dialog", { name: "Registrar corte" })).getByRole("button", { name: "Confirmar corte" }));
    await waitFor(() => expect(mocks.registerPointCut).toHaveBeenCalledTimes(1));
    const primera = mocks.registerPointCut.mock.calls[0][0];
    fireEvent.click(within(screen.getByRole("dialog", { name: "Registrar corte" })).getByRole("button", { name: "Volver a selección" }));

    fireEvent.click(screen.getByRole("button", { name: "Limpiar" }));
    marcarPiezas("2");
    fireEvent.click(screen.getByRole("button", { name: "Registrar corte" }));
    fireEvent.click(within(screen.getByRole("dialog", { name: "Registrar corte" })).getByRole("button", { name: "Confirmar corte" }));
    await waitFor(() => expect(mocks.registerPointCut).toHaveBeenCalledTimes(2));
    expect(mocks.registerPointCut.mock.calls[1][0].intentId).toBe(primera.intentId);
  });

  it("un rechazo del servidor se lee dentro del diálogo y conserva lo capturado", async () => {
    mocks.registerPointCut.mockRejectedValueOnce(
      rechazoDelServidor("Cambió el inventario del corte. Vuelve a la selección y revisa las piezas antes de confirmar.")
    );
    mount();
    fireEvent.click(screen.getByText("Centro"));
    marcarPiezas("2");
    fireEvent.click(screen.getByRole("button", { name: "Registrar corte" }));
    const dialogo = screen.getByRole("dialog", { name: "Registrar corte" });
    fireEvent.change(within(dialogo).getByLabelText("Comisión (%)"), { target: { value: "25" } });
    fireEvent.click(within(dialogo).getByRole("button", { name: "Confirmar corte" }));

    const motivo = await within(dialogo).findByRole("alert");
    expect(motivo).toHaveTextContent("Cambió el inventario del corte. Vuelve a la selección y revisa las piezas antes de confirmar.");
    expect(motivo).toHaveFocus();
    expect(within(dialogo).getByLabelText("Comisión (%)")).toHaveValue("25");
    expect(within(dialogo).getByRole("button", { name: "Confirmar corte" })).toBeEnabled();
  });

  it("retiro: reabrir el diálogo de la misma selección conserva la intención tras una respuesta perdida", async () => {
    mocks.withdrawFromPoint.mockRejectedValueOnce(respuestaPerdida());
    mount();
    fireEvent.click(screen.getByText("Centro"));
    marcarPiezas("2");
    fireEvent.click(screen.getByRole("button", { name: "Retirar al almacén" }));
    fireEvent.click(within(screen.getByRole("dialog", { name: "Retirar al almacén" })).getByRole("button", { name: "Confirmar retiro" }));
    await waitFor(() => expect(mocks.withdrawFromPoint).toHaveBeenCalledTimes(1));
    const primera = mocks.withdrawFromPoint.mock.calls[0][0];
    fireEvent.click(within(screen.getByRole("dialog", { name: "Retirar al almacén" })).getByRole("button", { name: "Volver a selección" }));

    fireEvent.click(screen.getByRole("button", { name: "Retirar al almacén" }));
    mocks.withdrawFromPoint.mockResolvedValueOnce({ withdrawn: false, units: 2 });
    fireEvent.click(within(screen.getByRole("dialog", { name: "Retirar al almacén" })).getByRole("button", { name: "Confirmar retiro" }));
    await screen.findByText(/ya estaba aplicado/i);
    expect(mocks.withdrawFromPoint.mock.calls[1][0]).toMatchObject({ intentId: primera.intentId, lines: primera.lines });
  });

  describe("una fila seleccionada que pierde todas sus piezas (#597)", () => {
    const BROCHE = "Broche · Rosa";
    /** Perfume con dos precios: 3 a $100 y 2 a $110. */
    const perfume = (consumedQty = 0) => [
      entry("pe-a1", { quantity: 3, consumedQty, markedPriceCents: 10000 }),
      entry("pe-a2", { quantity: 2, consumedQty, markedPriceCents: 11000, entryDate: "2026-11-05" }),
    ];
    /** Broche con dos precios: 2 a $50 y 2 a $55. */
    const broche = () => [
      entry("pe-b1", { productId: "p2", productName: "Broche", variantId: "v_rose", variantColor: "Rosa", markedPriceCents: 5000, quantity: 2, unitCostCents: 2000 }),
      entry("pe-b2", { productId: "p2", productName: "Broche", variantId: "v_rose", variantColor: "Rosa", markedPriceCents: 5500, quantity: 2, unitCostCents: 2000, entryDate: "2026-11-05" }),
    ];
    function marcarAmbas() {
      for (const fila of [FILA, BROCHE]) fireEvent.click(screen.getByRole("checkbox", { name: `Seleccionar ${fila}` }));
    }
    const campo = (label: string) => screen.getAllByLabelText(label)[0] as HTMLInputElement;

    beforeEach(() => {
      state.pointEntries = [...perfume(), ...broche()];
    });

    it("otra sesión retira Perfume: sale de la selección con aviso y viaja exactamente lo que la barra cuenta", async () => {
      mount();
      fireEvent.click(screen.getByText("Centro"));
      marcarAmbas();
      fireEvent.change(campo(`Piezas de ${FILA}`), { target: { value: "3" } });
      fireEvent.change(campo(`Piezas de ${FILA} a $100`), { target: { value: "2" } });
      fireEvent.change(campo(`Piezas de ${FILA} a $110`), { target: { value: "1" } });
      fireEvent.change(campo(`Piezas de ${BROCHE}`), { target: { value: "2" } });
      fireEvent.change(campo(`Piezas de ${BROCHE} a $50`), { target: { value: "1" } });
      fireEvent.change(campo(`Piezas de ${BROCHE} a $55`), { target: { value: "1" } });
      // Una baja en cada fila (escritorio y móvil pintan cada fila).
      for (const field of screen.getAllByLabelText("Piezas de baja")) fireEvent.change(field, { target: { value: "1" } });
      for (const field of screen.getAllByLabelText("Motivo de la baja")) fireEvent.change(field, { target: { value: "Raya en vitrina" } });
      expect(screen.getByText("2 productos · 7 piezas")).toBeInTheDocument(); // 3 + 2 de venta, 1 + 1 de baja

      // Otra sesión retira las cinco piezas de Perfume. Sin ventas activas, la fila desaparece del inventario.
      state.pointEntries = [...broche(), ...perfume(3)];
      repintar();

      // El aviso se anuncia como novedad (status) y nombra a la fila que salió.
      expect(screen.getByRole("status")).toHaveTextContent("Perfume · Ámbar ya no tiene piezas en el punto y salió de la selección.");
      expect(screen.queryByLabelText(`Seleccionar ${FILA}`)).toBeNull();
      // Se lee en la barra, donde la cuenta cambió: con una lista larga en teléfono, arriba de la pestaña no se ve.
      expect(screen.getByRole("status").closest(".sticky")).toBe(screen.getByRole("button", { name: "Registrar corte" }).closest(".sticky"));
      // La barra cuenta lo que sigue en la selección: sólo Broche (venta y baja).
      expect(screen.getByText("1 producto · 3 piezas")).toBeInTheDocument();
      // La captura de Broche queda intacta: cantidad, reparto por precio y baja.
      expect(screen.getByRole("checkbox", { name: `Seleccionar ${BROCHE}` })).toBeChecked();
      expect(campo(`Piezas de ${BROCHE}`)).toHaveValue("2");
      expect(campo(`Piezas de ${BROCHE} a $50`)).toHaveValue("1");
      expect(campo(`Piezas de ${BROCHE} a $55`)).toHaveValue("1");
      expect(screen.getByText("$105.00")).toBeInTheDocument();
      for (const field of screen.getAllByLabelText("Piezas de baja")) expect(field).toHaveValue("1");
      for (const field of screen.getAllByLabelText("Motivo de la baja")) expect(field).toHaveValue("Raya en vitrina");

      // Sin «Limpiar»: registra el corte de lo que quedó.
      mocks.registerPointCut.mockResolvedValue({ registered: true, totals: { netCents: 7600 } });
      fireEvent.click(screen.getByRole("button", { name: "Registrar corte" }));
      const dialogo = screen.getByRole("dialog", { name: "Registrar corte" });
      expect(within(dialogo).queryByText(/Perfume/)).toBeNull();
      expect(within(dialogo).getByText("1 × $50.00")).toBeInTheDocument();
      expect(within(dialogo).getByText("1 × $55.00")).toBeInTheDocument();
      expect(within(dialogo).getByText("Baja · Broche · Rosa · 1 pieza · Raya en vitrina")).toBeInTheDocument();
      fireEvent.click(within(dialogo).getByRole("button", { name: "Confirmar corte" }));
      await screen.findByText(/Corte registrado/i);

      // Lo que viaja es lo que la barra contó: un producto, dos de venta y una de baja.
      expect(mocks.registerPointCut).toHaveBeenCalledTimes(1);
      expect(mocks.registerPointCut.mock.calls[0][0]).toMatchObject({
        lines: [
          { productId: "p2", variantId: "v_rose", markedPriceCents: 5000, soldQty: 1 },
          { productId: "p2", variantId: "v_rose", markedPriceCents: 5500, soldQty: 1 },
        ],
        writeOffs: [{ productId: "p2", variantId: "v_rose", markedPriceCents: 5000, qty: 1, reason: "Raya en vitrina" }],
      });
      expect(JSON.stringify(mocks.registerPointCut.mock.calls[0][0])).not.toContain("p1");
    });

    it("otra sesión vende Perfume en un corte: sale de la selección igual, sin camino a volver a venderla", async () => {
      mount();
      fireEvent.click(screen.getByText("Centro"));
      marcarAmbas();
      fireEvent.change(campo(`Piezas de ${FILA}`), { target: { value: "3" } });
      fireEvent.change(campo(`Piezas de ${FILA} a $100`), { target: { value: "2" } });
      fireEvent.change(campo(`Piezas de ${FILA} a $110`), { target: { value: "1" } });
      fireEvent.change(campo(`Piezas de ${BROCHE}`), { target: { value: "2" } });
      fireEvent.change(campo(`Piezas de ${BROCHE} a $50`), { target: { value: "2" } });
      expect(screen.getByText("2 productos · 5 piezas")).toBeInTheDocument();

      // El corte de la otra sesión se lleva las cinco piezas de Perfume: la fila sigue en el inventario, sólo como vendida.
      state.pointEntries = [...broche(), ...perfume(3)];
      state.pointOperations = [{
        id: "corte_otro",
        storeId: point.storeId,
        pointId: point.id,
        kind: "corte",
        effectiveDate: "2026-11-20",
        confirmedAt: "2026-11-20T12:00:00.000Z",
        status: "pendiente_de_cobro",
        lines: [
          { productId: "p1", variantId: "v_amber", markedPriceCents: 10000, soldQty: 3 },
          { productId: "p1", variantId: "v_amber", markedPriceCents: 11000, soldQty: 2 },
        ],
        totals: { netCents: 32000 },
      }] as never;
      repintar();

      expect(screen.getByRole("status")).toHaveTextContent("Perfume · Ámbar ya no tiene piezas en el punto y salió de la selección.");
      expect(screen.getByText("1 producto · 2 piezas")).toBeInTheDocument();
      expect(campo(`Piezas de ${BROCHE} a $50`)).toHaveValue("2");
      // En «Todo» la fila vendida se ve, pero no se puede volver a marcar.
      fireEvent.change(screen.getByLabelText("Ver"), { target: { value: "todo" } });
      for (const checkbox of screen.getAllByLabelText(`Seleccionar ${FILA}`)) expect(checkbox).toBeDisabled();
      expect(screen.getAllByRole("button", { name: "5 vendidas" }).length).toBeGreaterThan(0);

      // El retiro de lo que quedó lleva sólo a Broche: sin pieza de más, sin «Limpiar».
      mocks.withdrawFromPoint.mockResolvedValue({ withdrawn: true, units: 2 });
      fireEvent.click(screen.getByRole("button", { name: "Retirar al almacén" }));
      fireEvent.click(within(screen.getByRole("dialog", { name: "Retirar al almacén" })).getByRole("button", { name: "Confirmar retiro" }));
      await screen.findByText(/Retiro: 2 piezas/i);
      expect(mocks.withdrawFromPoint).toHaveBeenCalledTimes(1);
      expect(mocks.withdrawFromPoint.mock.calls[0][0].lines).toEqual([{ productId: "p2", variantId: "v_rose", qty: 2 }]);
      expect(mocks.registerPointCut).not.toHaveBeenCalled();
    });

    it("si otra sesión se lleva TODA la selección con el diálogo abierto, muestra el faltante y bloquea el corte", async () => {
      mount();
      fireEvent.click(screen.getByText("Centro"));
      marcarAmbas();
      fireEvent.change(campo(`Piezas de ${FILA}`), { target: { value: "3" } });
      fireEvent.change(campo(`Piezas de ${FILA} a $100`), { target: { value: "2" } });
      fireEvent.change(campo(`Piezas de ${FILA} a $110`), { target: { value: "1" } });
      fireEvent.change(campo(`Piezas de ${BROCHE} a $50`), { target: { value: "1" } });
      fireEvent.click(screen.getByRole("button", { name: "Registrar corte" }));
      const dialogo = screen.getByRole("dialog", { name: "Registrar corte" });
      expect(within(dialogo).getByText("2 × $100.00")).toBeInTheDocument();

      // Mientras revisa el diálogo, otra sesión agota las piezas de AMBOS productos: la selección entera se va sola.
      state.pointEntries = [...perfume(3), ...broche().map((piece) => ({ ...piece, consumedQty: piece.quantity }))];
      repintar();

      // No sustituye la entrada que se revisó por otra asignación automática.
      expect(within(dialogo).getByRole("alert")).toHaveTextContent("La asignación que revisaste ya no está disponible");
      expect(within(dialogo).getByRole("button", { name: "Confirmar corte" })).toBeDisabled();
      expect(within(dialogo).queryByText(/identificador de intento/i)).toBeNull();
      expect(mocks.registerPointCut).not.toHaveBeenCalled();
      fireEvent.click(within(dialogo).getByRole("button", { name: "Revisar inventario actual" }));
      expect(within(dialogo).getByRole("alert")).toHaveTextContent("No hay suficientes piezas a ese precio para vender 2: faltan 2.");

      // Al volver no queda selección: no hay nada que confirmar hasta capturar de nuevo.
      fireEvent.click(within(dialogo).getByRole("button", { name: "Volver a selección" }));
      expect(screen.queryByRole("button", { name: "Registrar corte" })).toBeNull();

      // Vuelven las piezas y captura OTRA venta: empieza de cero — otra intención, la fecha de hoy,
      // la comisión del punto y sin observaciones ajenas.
      state.pointEntries = [...perfume(), ...broche()];
      repintar();
      fireEvent.click(screen.getByRole("checkbox", { name: `Seleccionar ${BROCHE}` }));
      fireEvent.change(campo(`Piezas de ${BROCHE} a $50`), { target: { value: "1" } });
      fireEvent.click(screen.getByRole("button", { name: "Registrar corte" }));
      const nueva = screen.getByRole("dialog", { name: "Registrar corte" });
      fireEvent.change(within(nueva).getByLabelText("Observaciones"), { target: { value: "Cierre del día" } });
      mocks.registerPointCut.mockResolvedValueOnce({ registered: true, totals: { netCents: 4000 } });
      fireEvent.click(within(nueva).getByRole("button", { name: "Confirmar corte" }));
      await screen.findByText(/Corte registrado/i);
      const segunda = mocks.registerPointCut.mock.calls[0][0];
      expect(segunda.intentId).toMatch(/^[0-9a-z-]{10,}$/);
      expect(segunda.effectiveDate).toBe(todayIso());
      expect(segunda.commissionRate).toBe(0.2);
      expect(segunda.observations).toBe("Cierre del día");
    });

    it("retiro: si la selección se va entera con el diálogo abierto, conserva la cantidad y bloquea confirmar", async () => {
      mount();
      fireEvent.click(screen.getByText("Centro"));
      marcarAmbas();
      fireEvent.change(campo(`Piezas de ${FILA}`), { target: { value: "2" } });
      fireEvent.change(campo(`Piezas de ${FILA} a $100`), { target: { value: "2" } });
      fireEvent.click(screen.getByRole("button", { name: "Retirar al almacén" }));
      const dialogo = screen.getByRole("dialog", { name: "Retirar al almacén" });
      state.pointEntries = [...perfume(3), ...broche().map((piece) => ({ ...piece, consumedQty: piece.quantity }))];
      repintar();
      expect(within(dialogo).getByRole("alert")).toHaveTextContent("Se conservó la cantidad capturada");
      expect(within(dialogo).getByRole("button", { name: "Confirmar retiro" })).toBeDisabled();
      expect(mocks.withdrawFromPoint).not.toHaveBeenCalled();
    });

    it("si la fila vuelve con piezas nuevas, regresa sin marcar y sin el reparto viejo", async () => {
      mount();
      fireEvent.click(screen.getByText("Centro"));
      marcarAmbas();
      fireEvent.change(campo(`Piezas de ${FILA}`), { target: { value: "3" } });
      fireEvent.change(campo(`Piezas de ${FILA} a $100`), { target: { value: "2" } });
      fireEvent.change(campo(`Piezas de ${FILA} a $110`), { target: { value: "1" } });
      state.pointEntries = [...broche(), ...perfume(3)];
      repintar();
      expect(screen.getByRole("status")).toHaveTextContent(/Perfume · Ámbar ya no tiene piezas en el punto y salió de la selección/);

      // Otra sesión surte de nuevo Perfume: entra como cualquier fila nueva.
      state.pointEntries = [...broche(), entry("pe-a9", { quantity: 4 })];
      repintar();
      expect(screen.getByRole("checkbox", { name: `Seleccionar ${FILA}` })).not.toBeChecked();
      fireEvent.click(screen.getByRole("checkbox", { name: `Seleccionar ${FILA}` }));
      // El reparto que tenía antes (2 a $100 y 1 a $110) no resurge: la fila tiene UN precio y arranca en 1.
      expect(screen.queryByLabelText(`Piezas de ${FILA} a $100`)).toBeNull();
      expect(campo(`Piezas de ${FILA}`)).toHaveValue("1");
      expect(screen.getByText("2 productos · 2 piezas")).toBeInTheDocument();
      expect(campo(`Piezas de ${BROCHE}`)).toHaveValue("1");
      // La selección sigue siendo operable sin «Limpiar».
      expect(screen.getByRole("button", { name: "Registrar corte" })).toBeDisabled(); // Broche aún sin repartir
      fireEvent.change(campo(`Piezas de ${BROCHE} a $50`), { target: { value: "1" } });
      await waitFor(() => expect(screen.getByRole("button", { name: "Registrar corte" })).toBeEnabled());
    });

    it("con el diálogo abierto, la disponibilidad agotada se explica antes de confirmar; después ya no se ofrece", async () => {
      mount();
      fireEvent.click(screen.getByText("Centro"));
      marcarAmbas();
      fireEvent.change(campo(`Piezas de ${FILA}`), { target: { value: "3" } });
      fireEvent.change(campo(`Piezas de ${FILA} a $100`), { target: { value: "2" } });
      fireEvent.change(campo(`Piezas de ${FILA} a $110`), { target: { value: "1" } });
      fireEvent.change(campo(`Piezas de ${BROCHE} a $50`), { target: { value: "1" } });
      fireEvent.click(screen.getByRole("button", { name: "Registrar corte" }));
      let dialogo = screen.getByRole("dialog", { name: "Registrar corte" });
      expect(within(dialogo).getByText("2 × $100.00")).toBeInTheDocument();

      // Mientras revisa el diálogo, otra sesión se lleva las piezas de Perfume (la ficha se vuelve a pintar al escribir).
      state.pointEntries = [...broche(), ...perfume(3)];
      fireEvent.change(within(dialogo).getByLabelText("Observaciones"), { target: { value: "Cierre del día" } });

      // La asignación capturada queda congelada y se bloquea hasta revisar el inventario actual.
      expect(within(dialogo).getByRole("alert")).toHaveTextContent("La asignación que revisaste ya no está disponible");
      expect(within(dialogo).getByRole("button", { name: "Confirmar corte" })).toBeDisabled();
      expect(mocks.registerPointCut).not.toHaveBeenCalled();

      // Al volver, Perfume ya salió con aviso: lo que sigue es sólo Broche.
      fireEvent.click(within(dialogo).getByRole("button", { name: "Volver a selección" }));
      expect(screen.getByRole("status")).toHaveTextContent("Perfume · Ámbar ya no tiene piezas en el punto y salió de la selección.");
      expect(screen.getByText("1 producto · 1 pieza")).toBeInTheDocument();
      mocks.registerPointCut.mockResolvedValueOnce({ registered: true, totals: { netCents: 4000 } });
      fireEvent.click(screen.getByRole("button", { name: "Registrar corte" }));
      dialogo = screen.getByRole("dialog", { name: "Registrar corte" });
      expect(within(dialogo).queryByText(/Perfume/)).toBeNull();
      fireEvent.click(within(dialogo).getByRole("button", { name: "Confirmar corte" }));
      await screen.findByText(/Corte registrado/i);
      expect(mocks.registerPointCut.mock.calls[0][0].lines).toEqual([{ productId: "p2", variantId: "v_rose", markedPriceCents: 5000, soldQty: 1 }]);
    });
  });

  describe("un intento sin respuesta se revisa aunque el inventario cambie (#598)", () => {
    /** La reproducción: tres de cinco piezas, respuesta perdida, y luego el inventario se actualiza. */
    async function intentoSinRespuesta(cantidad: string, consumedQty: number, resto: PointEntry[] = []) {
      mocks.registerPointCut.mockRejectedValueOnce(respuestaPerdida());
      state.pointEntries = [entry("pe-a"), ...resto];
      mount();
      fireEvent.click(screen.getByText("Centro"));
      marcarPiezas(cantidad);
      fireEvent.click(screen.getByRole("button", { name: "Registrar corte" }));
      const dialogo = screen.getByRole("dialog", { name: "Registrar corte" });
      fireEvent.change(within(dialogo).getByLabelText("Fecha efectiva"), { target: { value: "2026-11-15" } });
      fireEvent.change(within(dialogo).getByLabelText("Comisión (%)"), { target: { value: "25" } });
      fireEvent.change(within(dialogo).getByLabelText("Observaciones"), { target: { value: "Cliente recogió en la tarde" } });
      fireEvent.click(within(dialogo).getByRole("button", { name: "Confirmar corte" }));
      await waitFor(() => expect(mocks.registerPointCut).toHaveBeenCalledTimes(1));
      fireEvent.click(within(dialogo).getByRole("button", { name: "Volver a selección" }));
      // El inventario se actualiza como si esas piezas ya se hubieran consumido.
      state.pointEntries = [entry("pe-a", { consumedQty }), ...resto];
      repintar();
      return mocks.registerPointCut.mock.calls[0][0];
    }
    const avisos = () => screen.getAllByRole("status").map((node) => node.textContent ?? "");

    it("después de recargar, comprueba por callable el corte guardado y reusa su misma captura", async () => {
      const payload = {
        storeId: point.storeId,
        pointId: point.id,
        intentId: "durable-cut-after-reload",
        effectiveDate: "2026-11-15",
        commissionRate: 0.25,
        lines: [{ productId: "p1", variantId: "v_amber", markedPriceCents: 10000, soldQty: 2 }],
        writeOffs: [],
        expectedSaleAllocations: [{ lineIndex: 0, allocations: [{ entryId: "pe-a", quantity: 2 }] }],
        expectedWriteOffAllocations: [],
      };
      mocks.authUser = { uid: "operator-after-reload" };
      mocks.managePointOperationIntent.mockImplementation(async (input: { action: string; kind?: string }) =>
        input.action === "load" && input.kind === "cut"
          ? { intent: { storeId: point.storeId, pointId: point.id, ownerUid: "operator-after-reload", kind: "cut", intentId: payload.intentId, payload } }
          : input.action === "load" ? { intent: null } : { cleared: true });
      mocks.registerPointCut.mockResolvedValueOnce({ registered: false, alreadyRegistered: true, totals: { netCents: 16000 } });
      mount();
      fireEvent.click(screen.getByText("Centro"));

      fireEvent.click(await screen.findByRole("button", { name: "Comprobar corte anterior" }));
      await screen.findByText(/corte anterior ya estaba registrado/i);
      expect(mocks.registerPointCut).toHaveBeenCalledWith(payload);
      expect(mocks.managePointOperationIntent).toHaveBeenCalledWith(expect.objectContaining({
        action: "clear", storeId: point.storeId, pointId: point.id, kind: "cut", intentId: payload.intentId,
      }));
      expect(screen.queryByRole("button", { name: "Comprobar corte anterior" })).toBeNull();
    });

    it("corte: «Registrar corte» se bloquea, pero el mismo intento sigue a la mano y el servidor responde que ya estaba registrado", async () => {
      const primera = await intentoSinRespuesta("3", 3);
      // La selección ya no se puede registrar: sólo quedan 2 piezas…
      expect(screen.getByRole("alert")).toHaveTextContent("sólo hay 2 disponibles (pediste 3).");
      expect(screen.getByRole("button", { name: "Registrar corte" })).toBeDisabled();
      // …pero el intento anterior se anuncia y se puede revisar sin resolver nada contra el inventario de ahora.
      expect(avisos()).toContain("No llegó la respuesta del último corte.");
      // Va en la MISMA barra que la acción bloqueada: donde la operadora mira, no arriba de la lista.
      expect(screen.getByRole("button", { name: "Revisar ese corte" }).closest(".sticky")).toBe(screen.getByRole("button", { name: "Registrar corte" }).closest(".sticky"));
      mocks.registerPointCut.mockResolvedValueOnce({ registered: false, alreadyRegistered: true, totals: { netCents: 22500 } });
      fireEvent.click(screen.getByRole("button", { name: "Revisar ese corte" }));
      const reabierto = screen.getByRole("dialog", { name: "Registrar corte" });
      expect(within(reabierto).getByText("3 × $100.00")).toBeInTheDocument();
      expect(within(reabierto).getByLabelText("Fecha efectiva")).toHaveValue("2026-11-15");
      expect(within(reabierto).getByLabelText("Comisión (%)")).toHaveValue("25");
      expect(within(reabierto).getByLabelText("Observaciones")).toHaveValue("Cliente recogió en la tarde");
      fireEvent.click(within(reabierto).getByRole("button", { name: "Confirmar corte" }));

      // El servidor responde sobre la MISMA intención: mismo intentId y lo que ella revisó entonces.
      await screen.findByText(/ya estaba registrado/i);
      expect(mocks.registerPointCut).toHaveBeenCalledTimes(2);
      expect(mocks.registerPointCut.mock.calls[1][0]).toMatchObject({
        intentId: primera.intentId,
        effectiveDate: "2026-11-15",
        commissionRate: 0.25,
        observations: "Cliente recogió en la tarde",
        lines: primera.lines,
        expectedSaleAllocations: primera.expectedSaleAllocations,
      });
      // Resultado confirmado: el aviso se retira y la selección se limpia.
      await waitFor(() => expect(screen.queryByRole("button", { name: "Revisar ese corte" })).toBeNull());
      expect(screen.getByRole("checkbox", { name: `Seleccionar ${FILA}` })).not.toBeChecked();
    });

    it("corte: si el servidor rechaza el intento revisado, la captura se conserva para corregirla", async () => {
      const primera = await intentoSinRespuesta("3", 3);
      mocks.registerPointCut.mockRejectedValueOnce(
        rechazoDelServidor("Cambió el inventario del corte. Vuelve a la selección y revisa las piezas antes de confirmar.")
      );
      fireEvent.click(screen.getByRole("button", { name: "Revisar ese corte" }));
      const reabierto = screen.getByRole("dialog", { name: "Registrar corte" });
      fireEvent.click(within(reabierto).getByRole("button", { name: "Confirmar corte" }));

      // El motivo se lee en el diálogo y la captura sigue intacta.
      const motivo = await within(reabierto).findByRole("alert");
      expect(motivo).toHaveTextContent("Cambió el inventario del corte. La asignación que revisaste ya no está disponible; revisa las piezas antes de confirmar.");
      expect(within(reabierto).getByText("3 × $100.00")).toBeInTheDocument();
      expect(within(reabierto).getByLabelText("Comisión (%)")).toHaveValue("25");
      expect(within(reabierto).getByRole("button", { name: "Confirmar corte" })).toBeDisabled();

      // Rechazo declarado: no se escribió nada. La captura sigue en la selección para corregirla.
      fireEvent.click(within(reabierto).getByRole("button", { name: "Volver a selección" }));
      await waitFor(() => expect(screen.queryByRole("button", { name: "Revisar ese corte" })).toBeNull());
      expect(screen.getByRole("checkbox", { name: `Seleccionar ${FILA}` })).toBeChecked();
      expect(screen.getAllByLabelText(`Piezas de ${FILA}`)[0]).toHaveValue("3");
      // La operadora corrige a lo que hay (2) y registra contra el inventario de ahora.
      fireEvent.change(screen.getAllByLabelText(`Piezas de ${FILA}`)[0], { target: { value: "2" } });
      fireEvent.click(screen.getByRole("button", { name: "Registrar corte" }));
      expect(within(screen.getByRole("dialog", { name: "Registrar corte" })).getByText("2 × $100.00")).toBeInTheDocument();
      mocks.registerPointCut.mockResolvedValueOnce({ registered: true, totals: { netCents: 15000 } });
      fireEvent.click(within(screen.getByRole("dialog", { name: "Registrar corte" })).getByRole("button", { name: "Confirmar corte" }));
      await screen.findByText(/Corte registrado/i);
      expect(mocks.registerPointCut.mock.calls[2][0]).toMatchObject({
        intentId: primera.intentId,
        lines: [{ productId: "p1", variantId: "v_amber", markedPriceCents: 10000, soldQty: 2 }],
      });
    });

    it("retiro: el mismo intento se revisa aunque ya no alcancen las piezas", async () => {
      mocks.withdrawFromPoint.mockRejectedValueOnce(respuestaPerdida());
      mount();
      fireEvent.click(screen.getByText("Centro"));
      marcarPiezas("3");
      fireEvent.click(screen.getByRole("button", { name: "Retirar al almacén" }));
      fireEvent.click(within(screen.getByRole("dialog", { name: "Retirar al almacén" })).getByRole("button", { name: "Confirmar retiro" }));
      await waitFor(() => expect(mocks.withdrawFromPoint).toHaveBeenCalledTimes(1));
      const primera = mocks.withdrawFromPoint.mock.calls[0][0];
      fireEvent.click(within(screen.getByRole("dialog", { name: "Retirar al almacén" })).getByRole("button", { name: "Volver a selección" }));
      state.pointEntries = [entry("pe-a", { consumedQty: 3 })];
      repintar();

      expect(screen.getByRole("button", { name: "Retirar al almacén" })).toBeDisabled();
      expect(avisos()).toContain("No llegó la respuesta del último retiro.");
      mocks.withdrawFromPoint.mockResolvedValueOnce({ withdrawn: false, alreadyWithdrawn: true, units: 3 });
      fireEvent.click(screen.getByRole("button", { name: "Revisar ese retiro" }));
      const reabierto = screen.getByRole("dialog", { name: "Retirar al almacén" });
      expect(within(reabierto).getByText(/Perfume · Ámbar × 3/)).toBeInTheDocument();
      fireEvent.click(within(reabierto).getByRole("button", { name: "Confirmar retiro" }));

      await screen.findByText(/ya estaba aplicado/i);
      expect(mocks.withdrawFromPoint).toHaveBeenCalledTimes(2);
      expect(mocks.withdrawFromPoint.mock.calls[1][0]).toMatchObject({
        intentId: primera.intentId,
        lines: primera.lines,
        expectedAllocations: primera.expectedAllocations,
      });
      await waitFor(() => expect(screen.queryByRole("button", { name: "Revisar ese retiro" })).toBeNull());
    });

    it("aunque la fila salga de la selección por falta de piezas, el intento sigue a la mano y se puede resolver", async () => {
      const primera = await intentoSinRespuesta("5", 5);
      // Sin piezas, la fila sale de la selección con su aviso…
      expect(avisos()).toContain("Perfume · Ámbar ya no tiene piezas en el punto y salió de la selección.");
      expect(screen.queryByRole("button", { name: "Registrar corte" })).toBeNull();
      // …pero el intento sin respuesta no se pierde con ella.
      mocks.registerPointCut.mockResolvedValueOnce({ registered: false, alreadyRegistered: true, totals: { netCents: 37500 } });
      fireEvent.click(screen.getByRole("button", { name: "Revisar ese corte" }));
      const reabierto = screen.getByRole("dialog", { name: "Registrar corte" });
      expect(within(reabierto).getByText("5 × $100.00")).toBeInTheDocument();
      fireEvent.click(within(reabierto).getByRole("button", { name: "Confirmar corte" }));
      await screen.findByText(/ya estaba registrado/i);
      expect(mocks.registerPointCut.mock.calls[1][0]).toMatchObject({ intentId: primera.intentId, lines: primera.lines });
      await waitFor(() => expect(screen.queryByRole("button", { name: "Revisar ese corte" })).toBeNull());
    });

    it("lo que se captura sin revisar ese intento es otra operación: otra intención y el inventario de ahora", async () => {
      const broche = entry("pe-b", { productId: "p2", productName: "Broche", variantId: "v_rose", variantColor: "Rosa", quantity: 3 });
      const primera = await intentoSinRespuesta("5", 5, [broche]);
      expect(screen.getByRole("button", { name: "Revisar ese corte" })).toBeInTheDocument();

      // La operadora deja el intento sin revisar y captura otra cosa.
      fireEvent.click(screen.getByRole("checkbox", { name: "Seleccionar Broche · Rosa" }));
      fireEvent.click(screen.getByRole("button", { name: "Registrar corte" }));
      const dialogo = screen.getByRole("dialog", { name: "Registrar corte" });
      expect(within(dialogo).getByText("1 × $100.00")).toBeInTheDocument();
      expect(within(dialogo).queryByText(/Perfume/)).toBeNull();
      // Arranca como operación nueva: fecha de hoy, comisión del punto y sin observaciones ajenas.
      expect(within(dialogo).getByLabelText("Fecha efectiva")).toHaveValue(todayIso());
      expect(within(dialogo).getByLabelText("Comisión (%)")).toHaveValue("20");
      expect(within(dialogo).getByLabelText("Observaciones")).toHaveValue("");
      mocks.registerPointCut.mockResolvedValueOnce({ registered: true, totals: { netCents: 8000 } });
      fireEvent.click(within(dialogo).getByRole("button", { name: "Confirmar corte" }));
      await screen.findByText(/Corte registrado/i);

      const segunda = mocks.registerPointCut.mock.calls[1][0];
      expect(segunda.intentId).not.toBe(primera.intentId);
      expect(segunda).toMatchObject({
        effectiveDate: todayIso(),
        commissionRate: 0.2,
        lines: [{ productId: "p2", variantId: "v_rose", markedPriceCents: 10000, soldQty: 1 }],
      });
    });
  });
});

describe("#597: «Vendidas» marca en Cortes cada corte que vendió esa variedad", () => {
  const point = { id: "store_olivia__centro", storeId: "store_olivia", name: "Centro", active: true, commissionRate: 0.2, createdAt: NOW, updatedAt: NOW };
  const AMBAR = "Perfume · Ámbar";
  const ROSA = "Perfume · Rosa";
  function entry(id: string, variantId: string, variantColor: string, consumedQty: number): PointEntry {
    return {
      id, storeId: point.storeId, pointId: point.id, productId: "p1", productName: "Perfume", variantId, variantColor,
      entryDate: "2026-11-01", quantity: 5, consumedQty, markedPriceCents: 10000, unitCostCents: 4000, createdAt: NOW, updatedAt: NOW,
    } as PointEntry;
  }
  type Line = { productId: string; variantId: string; markedPriceCents: number; soldQty: number };
  const ambar = (soldQty: number): Line => ({ productId: "p1", variantId: "v_amber", markedPriceCents: 10000, soldQty });
  const rosa = (soldQty: number): Line => ({ productId: "p1", variantId: "v_rose", markedPriceCents: 10000, soldQty });
  function corte(id: string, date: string, lines: Line[], extra: Record<string, unknown> = {}) {
    return {
      id, storeId: point.storeId, pointId: point.id, kind: "corte", effectiveDate: date, confirmedAt: `${date}T12:00:00.000Z`,
      status: "pendiente_de_cobro", lines, totals: { netCents: 8000 * lines.reduce((sum, line) => sum + line.soldQty, 0) }, ...extra,
    };
  }
  // #599: the history is a table; a marked cut reads its caption in the row right above it.
  // (An annulled cut is hidden by default in the history: no row, no mark.)
  const cutRow = (id: string) => document.getElementById(`cut-row-${id}`);
  const caption = (id: string) => {
    const above = cutRow(id)?.previousElementSibling;
    return above && /^Vendió \d+ de /.test(above.textContent ?? "") ? above : null;
  };
  const marked = (id: string) => !!cutRow(id)?.classList.contains("bg-terracotta-soft");

  beforeEach(() => {
    state.points = [point];
    state.pointEntries = [entry("pe-amber", "v_amber", "Ámbar", 4), entry("pe-rose", "v_rose", "Rosa", 2)];
    // Ámbar was sold by THREE cuts; one more sold Rosa only; one was annulled.
    state.pointOperations = [
      corte("corte_viejo", "2026-11-10", [ambar(2)]),
      corte("corte_mixto", "2026-11-14", [ambar(1), rosa(1)]),
      corte("corte_otra", "2026-11-16", [rosa(1)]),
      corte("corte_anulado", "2026-11-18", [ambar(3)], { status: "anulado" }),
      corte("corte_reciente", "2026-11-20", [ambar(1)]),
    ] as never;
    state.pointExhibitors = [];
    vi.clearAllMocks();
  });

  /** «Vendidas» → the link of the Ámbar row, as the operator taps it. */
  async function seguirElVinculo() {
    mount();
    fireEvent.click(screen.getByText("Centro"));
    fireEvent.change(screen.getByLabelText("Ver"), { target: { value: "vendidas" } });
    fireEvent.click(screen.getAllByRole("button", { name: "4 vendidas" })[0]);
    await waitFor(() => expect(cutRow("corte_reciente")!).toHaveFocus());
  }

  it("llega con el foco en el último corte y TODOS los que vendieron esa variedad marcados, cada uno con lo que vendió", async () => {
    await seguirElVinculo();

    // The list names neither product nor pieces by itself: the mark says both.
    expect(marked("corte_viejo")).toBe(true);
    expect(caption("corte_viejo")).toHaveTextContent(`Vendió 2 de ${AMBAR}`);
    expect(marked("corte_mixto")).toBe(true);
    expect(caption("corte_mixto")).toHaveTextContent(`Vendió 1 de ${AMBAR}`);
    expect(marked("corte_reciente")).toBe(true);
    expect(caption("corte_reciente")).toHaveTextContent(`Vendió 1 de ${AMBAR}`);
    // The mark is a theme token, not a hard-coded colour.
    for (const id of ["corte_viejo", "corte_mixto", "corte_reciente"]) expect(cutRow(id)).toHaveClass("bg-terracotta-soft");
    // Another variety's cut and the annulled one stay as they were.
    expect(marked("corte_otra")).toBe(false);
    expect(caption("corte_otra")).toBeNull();
    expect(marked("corte_anulado")).toBe(false);
    expect(caption("corte_anulado")).toBeNull();
    // The focus stays where it was: the most recent cut that sold the variety.
    expect(cutRow("corte_reciente")!).toHaveFocus();
  });

  it("actuar sobre un corte retira SU marca; salir de la pestaña retira las demás", async () => {
    await seguirElVinculo();

    fireEvent.click(within(cutRow("corte_mixto")!).getByRole("button", { name: /Corregir corte/ }));
    expect(marked("corte_mixto")).toBe(false);
    expect(caption("corte_mixto")).toBeNull();
    expect(marked("corte_viejo")).toBe(true);
    expect(marked("corte_reciente")).toBe(true);
    fireEvent.click(within(screen.getByRole("dialog", { name: "Corregir corte" })).getByRole("button", { name: "Cancelar" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Corregir corte" })).toBeNull());
    // Closing the dialog without acting again does not bring the mark back.
    expect(marked("corte_mixto")).toBe(false);

    fireEvent.click(screen.getByRole("tab", { name: "Inventario" }));
    fireEvent.click(screen.getByRole("tab", { name: "Cortes" }));
    expect(screen.getByRole("tab", { name: "Cortes", selected: true })).toBeInTheDocument();
    for (const id of ["corte_viejo", "corte_reciente"]) {
      expect(marked(id)).toBe(false);
      expect(caption(id)).toBeNull();
    }
  });

  it("seguir el vínculo de otra variedad marca SUS cortes y sustituye las marcas anteriores", async () => {
    await seguirElVinculo();
    expect(marked("corte_viejo")).toBe(true);

    fireEvent.click(screen.getByRole("tab", { name: "Inventario" }));
    fireEvent.click(screen.getAllByRole("button", { name: "2 vendidas" })[0]);
    await waitFor(() => expect(cutRow("corte_otra")!).toHaveFocus());
    expect(marked("corte_otra")).toBe(true);
    expect(caption("corte_otra")).toHaveTextContent(`Vendió 1 de ${ROSA}`);
    expect(marked("corte_mixto")).toBe(true);
    expect(caption("corte_mixto")).toHaveTextContent(`Vendió 1 de ${ROSA}`);
    // The cuts that sold Ámbar only are no longer marked.
    for (const id of ["corte_viejo", "corte_reciente", "corte_anulado"]) {
      expect(marked(id)).toBe(false);
      expect(caption(id)).toBeNull();
    }
  });

  it("con «Por cobrar» o un periodo elegidos, el vínculo limpia el filtro y deja visibles los cortes que vendieron la variedad", async () => {
    // The newest cut that sold Ámbar is paid and the oldest is from another month:
    // a filter left on (#599) would hide the very cuts the link comes to show.
    state.pointOperations = [
      corte("corte_viejo", "2026-10-10", [ambar(2)]),
      corte("corte_mixto", "2026-11-14", [ambar(1), rosa(1)]),
      corte("corte_otra", "2026-11-16", [rosa(1)]),
      corte("corte_reciente", "2026-11-20", [ambar(1)], { status: "cobrado" }),
    ] as never;
    mount();
    fireEvent.click(screen.getByText("Centro"));
    fireEvent.click(screen.getByRole("tab", { name: "Cortes" }));
    await waitFor(() => expect(cutRow("corte_reciente")!).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: /^Por cobrar \(\d+\)$/ }));
    await waitFor(() => expect(cutRow("corte_reciente")).toBeNull());
    fireEvent.change(screen.getByLabelText("Periodo"), { target: { value: "2026-11" } });
    await waitFor(() => expect(cutRow("corte_viejo")).toBeNull());

    fireEvent.click(screen.getByRole("tab", { name: "Inventario" }));
    fireEvent.change(screen.getByLabelText("Ver"), { target: { value: "vendidas" } });
    fireEvent.click(screen.getAllByRole("button", { name: "4 vendidas" })[0]);
    // Every cut that sold the variety is back on screen, marked, with the focus on the newest.
    await waitFor(() => expect(cutRow("corte_reciente")!).toHaveFocus());
    for (const id of ["corte_viejo", "corte_mixto", "corte_reciente"]) expect(marked(id)).toBe(true);
    expect(screen.getByRole("button", { name: /^Por cobrar/ })).toHaveAttribute("aria-pressed", "false");
    expect((screen.getByLabelText("Periodo") as HTMLSelectElement).value).toBe("");
  });

  it("entrar a Cortes por la pestaña no marca ningún corte", async () => {
    mount();
    fireEvent.click(screen.getByText("Centro"));
    fireEvent.click(screen.getByRole("tab", { name: "Cortes" }));
    expect(await screen.findByRole("tab", { name: "Cortes", selected: true })).toBeInTheDocument();
    await waitFor(() => expect(cutRow("corte_reciente")!).toBeInTheDocument());
    for (const id of ["corte_viejo", "corte_mixto", "corte_otra", "corte_anulado", "corte_reciente"]) {
      expect(marked(id)).toBe(false);
      expect(caption(id)).toBeNull();
    }
  });
});

describe("#598: la comisión que no es un porcentaje es un error y bloquea el corte", () => {
  const point = { id: "store_olivia__sur", storeId: "store_olivia", name: "Sur", active: true, commissionRate: 0.25, createdAt: NOW, updatedAt: NOW };
  const FILA = "Perfume · Ámbar";
  const ERROR = "Escribe un porcentaje entre 0 y 100, por ejemplo 20 o 12.5.";
  beforeEach(() => {
    state.points = [point];
    state.pointEntries = [{
      id: "pe-a", storeId: point.storeId, pointId: point.id, productId: "p1", productName: "Perfume", variantId: "v_amber", variantColor: "Ámbar",
      entryDate: "2026-11-01", quantity: 5, consumedQty: 0, markedPriceCents: 10000, unitCostCents: 4000, createdAt: NOW, updatedAt: NOW,
    } as PointEntry];
    state.pointOperations = [];
    state.pointExhibitors = [];
    vi.clearAllMocks();
  });
  function abrirCorte() {
    mount();
    fireEvent.click(screen.getByText("Sur"));
    fireEvent.click(screen.getByRole("checkbox", { name: `Seleccionar ${FILA}` }));
    fireEvent.click(screen.getByRole("button", { name: "Registrar corte" }));
    return screen.getByRole("dialog", { name: "Registrar corte" });
  }

  it("«veinte» se marca como error junto al campo, deshabilita «Confirmar corte» y no envía nada; «12,5» confirma con 12.5 %", async () => {
    const dialogo = abrirCorte();
    const campo = within(dialogo).getByLabelText("Comisión (%)");
    const confirmar = () => within(dialogo).getByRole("button", { name: "Confirmar corte" });
    // A fresh capture proposes the point's rate.
    expect(campo).toHaveValue("25");
    expect(confirmar()).toBeEnabled();

    fireEvent.change(campo, { target: { value: "veinte" } });
    expect(campo).toHaveAttribute("aria-invalid", "true");
    expect(within(dialogo).getByText(ERROR)).toBeInTheDocument();
    expect(campo).toHaveAccessibleDescription(ERROR);
    expect(confirmar()).toBeDisabled();
    fireEvent.click(confirmar());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mocks.registerPointCut).not.toHaveBeenCalled();

    // Out of range is the same error.
    fireEvent.change(campo, { target: { value: "120" } });
    expect(confirmar()).toBeDisabled();

    fireEvent.change(campo, { target: { value: "12,5" } });
    expect(campo).not.toHaveAttribute("aria-invalid");
    expect(within(dialogo).queryByText(ERROR)).toBeNull();
    expect(within(dialogo).getByText("Comisión (12.5%)")).toBeInTheDocument();
    expect(confirmar()).toBeEnabled();
    fireEvent.click(confirmar());
    await screen.findByText(/Corte registrado/i);
    expect(mocks.registerPointCut).toHaveBeenCalledTimes(1);
    expect(mocks.registerPointCut.mock.calls[0][0]).toMatchObject({ commissionRate: 0.125 });
  });

  it("vacía: se aplica la comisión del punto, y el campo y el resumen dicen cuál es", async () => {
    const dialogo = abrirCorte();
    const campo = within(dialogo).getByLabelText("Comisión (%)");
    const confirmar = () => within(dialogo).getByRole("button", { name: "Confirmar corte" });
    expect(within(dialogo).queryByText(/En blanco se aplica/)).toBeNull();
    fireEvent.change(campo, { target: { value: "" } });
    expect(campo).not.toHaveAttribute("aria-invalid");
    expect(within(dialogo).getByText("En blanco se aplica la del punto: 25%.")).toBeInTheDocument();
    expect(within(dialogo).getByText("Comisión (25%)")).toBeInTheDocument();
    expect(confirmar()).toBeEnabled();
    fireEvent.click(confirmar());
    await screen.findByText(/Corte registrado/i);
    expect(mocks.registerPointCut).toHaveBeenCalledTimes(1);
    expect(mocks.registerPointCut.mock.calls[0][0]).toMatchObject({ commissionRate: 0.25 });
  });

  it("mientras el porcentaje no es válido, el resumen no se atribuye ninguna tasa ni pinta importes con otra", () => {
    const dialogo = abrirCorte();
    // Con una tasa válida, las cifras que dependen de ella sí se leen.
    const cifra = (etiqueta: RegExp | string) => within(dialogo).getByText(etiqueta).closest("div")!;
    expect(cifra(/^Comisión \(\d/)).toHaveTextContent(/\$\d/);
    expect(cifra(/^Neto para /)).toHaveTextContent(/\$\d/);

    fireEvent.change(within(dialogo).getByLabelText("Comisión (%)"), { target: { value: "veinte" } });
    expect(within(dialogo).getByText("Comisión (revisa el porcentaje)")).toBeInTheDocument();
    expect(within(dialogo).queryByText(/^Comisión \(\d/)).toBeNull();
    // Ni la comisión, ni el neto, ni la ganancia se pintan con una tasa que la operadora no escribió.
    for (const etiqueta of [/^Comisión \(revisa/, /^Neto para /, /^Ganancia después de comisión/]) {
      expect(cifra(etiqueta), String(etiqueta)).toHaveTextContent(/—$/);
    }
    // La venta bruta y el costo no dependen de la tasa: se siguen leyendo.
    expect(cifra("Venta bruta")).toHaveTextContent(/\$\d/);
    expect(cifra("Costo vendido")).toHaveTextContent(/\$\d/);

    // Al corregir el porcentaje, las cifras vuelven.
    fireEvent.change(within(dialogo).getByLabelText(/^Comisión \(%\)/), { target: { value: "12,5" } });
    expect(cifra("Comisión (12.5%)")).toHaveTextContent(/\$\d/);
    expect(cifra(/^Neto para /)).toHaveTextContent(/\$\d/);
  });
});

describe("#598: las acciones del corte y del retiro quedan siempre al alcance", () => {
  const point = { id: "store_olivia__norte", storeId: "store_olivia", name: "Norte", active: true, commissionRate: 0.2, createdAt: NOW, updatedAt: NOW };
  const FILA = "Perfume · Ámbar";
  const rechazoDelServidor = (mensaje: string) =>
    Object.assign(new Error(`${mensaje} [400]`), { code: "functions/failed-precondition" });
  beforeEach(() => {
    state.points = [point];
    state.pointEntries = [{
      id: "pe-a", storeId: point.storeId, pointId: point.id, productId: "p1", productName: "Perfume", variantId: "v_amber", variantColor: "Ámbar",
      entryDate: "2026-11-01", quantity: 5, consumedQty: 0, markedPriceCents: 10000, unitCostCents: 4000, createdAt: NOW, updatedAt: NOW,
    } as PointEntry];
    state.pointOperations = [];
    state.pointExhibitors = [];
    vi.clearAllMocks();
  });
  function abrirFicha() {
    mount();
    fireEvent.click(screen.getByText("Norte"));
    fireEvent.click(screen.getByRole("checkbox", { name: `Seleccionar ${FILA}` }));
  }
  function abrirCorte() {
    abrirFicha();
    fireEvent.click(screen.getByRole("button", { name: "Registrar corte" }));
    return screen.getByRole("dialog", { name: "Registrar corte" });
  }
  function abrirRetiro() {
    abrirFicha();
    fireEvent.click(screen.getByRole("button", { name: "Retirar al almacén" }));
    return screen.getByRole("dialog", { name: "Retirar al almacén" });
  }
  /** La estructura de pie fijo (jsdom no mide): el diálogo es una columna, sólo
   * el contenido desplaza y las acciones quedan fuera de ese desplazamiento. */
  function pieFijo(dialogo: HTMLElement, accion: string) {
    const boton = within(dialogo).getByRole("button", { name: accion });
    expect(dialogo).toHaveClass("flex", "flex-col", "overflow-hidden");
    expect(dialogo).not.toHaveClass("overflow-y-auto");
    const cuerpos = [...dialogo.querySelectorAll<HTMLElement>(":scope > .overflow-y-auto")];
    expect(cuerpos).toHaveLength(1);
    const cuerpo = cuerpos[0];
    expect(cuerpo).not.toContainElement(boton);
    const pie = boton.closest("[data-dialog-footer]") as HTMLElement | null;
    expect(pie).not.toBeNull();
    expect(pie!.parentElement).toBe(dialogo);
    expect(pie).toBe(dialogo.lastElementChild);
    expect(pie).toHaveClass("shrink-0");
    return { boton, cuerpo, pie: pie! };
  }

  it("el diálogo del corte fija sus acciones al pie y sólo desplaza el contenido", () => {
    const dialogo = abrirCorte();
    const { cuerpo, pie } = pieFijo(dialogo, "Confirmar corte");
    for (const nombre of ["Volver a selección", "Cancelar operación", "Confirmar corte"]) {
      expect(pie).toContainElement(within(dialogo).getByRole("button", { name: nombre }));
    }
    // La captura vive en la parte que desplaza: piezas, fecha, comisión, observaciones y resumen.
    expect(cuerpo).toContainElement(within(cuerpo).getByText("1 × $100.00"));
    expect(cuerpo).toContainElement(within(cuerpo).getByLabelText("Fecha efectiva"));
    expect(cuerpo).toContainElement(within(cuerpo).getByLabelText("Comisión (%)"));
    expect(cuerpo).toContainElement(within(cuerpo).getByLabelText("Observaciones"));
    expect(cuerpo).toContainElement(within(cuerpo).getByText("Comisión (20%)"));
  });

  it("el resumen se lee en dos columnas también en teléfono, sin encoger la letra", () => {
    const dialogo = abrirCorte();
    const etiqueta = within(dialogo).getByText("Venta bruta");
    const cuadricula = etiqueta.closest(".grid") as HTMLElement;
    expect(cuadricula).toHaveClass("grid-cols-2");
    // Etiqueta y cifra conservan las clases del sistema de diseño.
    expect(etiqueta).toHaveClass("text-[11px]");
    expect(within(cuadricula).getByText("$100.00")).toHaveClass("serif-display", "tnum");
  });

  it("el rechazo de la confirmación se lee junto a «Confirmar corte», en el pie que no desplaza", async () => {
    mocks.registerPointCut.mockRejectedValueOnce(
      rechazoDelServidor("Cambió el inventario del corte. Vuelve a la selección y revisa las piezas antes de confirmar.")
    );
    const dialogo = abrirCorte();
    const { cuerpo, pie } = pieFijo(dialogo, "Confirmar corte");
    fireEvent.change(within(cuerpo).getByLabelText("Comisión (%)"), { target: { value: "25" } });
    fireEvent.click(within(dialogo).getByRole("button", { name: "Confirmar corte" }));

    const motivo = await within(dialogo).findByRole("alert");
    expect(motivo).toHaveTextContent("Cambió el inventario del corte. Vuelve a la selección y revisa las piezas antes de confirmar.");
    expect(pie).toContainElement(motivo);
    expect(cuerpo).not.toContainElement(motivo);
    expect(motivo).toHaveFocus();
    expect(within(dialogo).getByRole("button", { name: "Confirmar corte" })).toBeEnabled();
    expect(within(cuerpo).getByLabelText("Comisión (%)")).toHaveValue("25");
  });

  it("lo que bloquea confirmar también se lee en el pie: una fecha anterior a la entrega deja sin piezas", () => {
    const dialogo = abrirCorte();
    const { cuerpo, pie } = pieFijo(dialogo, "Confirmar corte");
    expect(within(dialogo).queryByRole("alert")).toBeNull();
    fireEvent.change(within(cuerpo).getByLabelText("Fecha efectiva"), { target: { value: "2026-10-15" } });

    const motivo = within(dialogo).getByRole("alert");
    expect(motivo).toHaveTextContent("No hay suficientes piezas a ese precio para vender 1: faltan 1.");
    expect(pie).toContainElement(motivo);
    expect(cuerpo).not.toContainElement(motivo);
    expect(within(dialogo).getByRole("button", { name: "Confirmar corte" })).toBeDisabled();
  });

  it("actualiza el corte abierto al cambiar el precio y la disponibilidad, conserva la captura y bloquea confirmar", () => {
    mount();
    fireEvent.click(screen.getByText("Norte"));
    fireEvent.click(screen.getByRole("checkbox", { name: `Seleccionar ${FILA}` }));
    fireEvent.click(screen.getByRole("button", { name: "Registrar corte" }));
    const dialogo = screen.getByRole("dialog", { name: "Registrar corte" });
    const confirm = within(dialogo).getByRole("button", { name: "Confirmar corte" });
    expect(confirm).toBeEnabled();
    state.pointEntries = state.pointEntries.map((entry) => ({ ...entry, markedPriceCents: 0, consumedQty: 5 }));
    mocks.state = state;
    fireEvent(window, new PopStateEvent("popstate"));
    const updatedDialog = screen.getByRole("dialog", { name: "Registrar corte" });
    expect(within(updatedDialog).getByText("Quedan 4 piezas en el punto.")).toBeInTheDocument();
    expect(within(updatedDialog).getByRole("alert")).toHaveTextContent("La asignación que revisaste ya no está disponible");
    expect(within(updatedDialog).getByRole("button", { name: "Confirmar corte" })).toBeDisabled();
    expect(within(updatedDialog).getByText("1 × $100.00")).toBeInTheDocument();
    fireEvent.click(within(updatedDialog).getByRole("button", { name: "Revisar inventario actual" }));
    expect(within(updatedDialog).getByText("Quedan 0 piezas en el punto.")).toBeInTheDocument();
    expect(within(updatedDialog).getByRole("alert")).toHaveTextContent("No hay suficientes piezas");
    expect(within(updatedDialog).queryByText("Venta bruta")).toBeNull();
  });

  it("actualiza el retiro abierto cuando otra sesión consume la existencia y conserva la cantidad capturada", () => {
    mount();
    fireEvent.click(screen.getByText("Norte"));
    fireEvent.click(screen.getByRole("checkbox", { name: `Seleccionar ${FILA}` }));
    fireEvent.click(screen.getByRole("button", { name: "Retirar al almacén" }));
    const dialogo = screen.getByRole("dialog", { name: "Retirar al almacén" });
    expect(within(dialogo).getByRole("button", { name: "Confirmar retiro" })).toBeEnabled();
    state.pointEntries = state.pointEntries.map((entry) => ({ ...entry, consumedQty: 5 }));
    mocks.state = state;
    fireEvent(window, new PopStateEvent("popstate"));
    const updatedDialog = screen.getByRole("dialog", { name: "Retirar al almacén" });
    expect(within(updatedDialog).getByText("Punto 0 → 0")).toBeInTheDocument();
    expect(within(updatedDialog).getByRole("button", { name: "Confirmar retiro" })).toBeDisabled();
    expect(within(updatedDialog).getByText(/Se conservó la cantidad capturada/i)).toBeInTheDocument();
  });

  it("el diálogo del retiro fija sus acciones igual y su rechazo se lee junto a «Confirmar retiro»", async () => {
    mocks.withdrawFromPoint.mockRejectedValueOnce(
      rechazoDelServidor("Cambió el inventario del retiro. Vuelve a la selección y revisa las piezas.")
    );
    const dialogo = abrirRetiro();
    const { cuerpo, pie } = pieFijo(dialogo, "Confirmar retiro");
    for (const nombre of ["Volver a selección", "Cancelar operación", "Confirmar retiro"]) {
      expect(pie).toContainElement(within(dialogo).getByRole("button", { name: nombre }));
    }
    expect(cuerpo).toContainElement(within(cuerpo).getByText(/Perfume · Ámbar × 1/));
    fireEvent.click(within(dialogo).getByRole("button", { name: "Confirmar retiro" }));

    const motivo = await within(dialogo).findByRole("alert");
    expect(motivo).toHaveTextContent("Cambió el inventario del retiro. Vuelve a la selección y revisa las piezas.");
    expect(pie).toContainElement(motivo);
    expect(cuerpo).not.toContainElement(motivo);
    expect(motivo).toHaveFocus();
    expect(within(dialogo).getByRole("button", { name: "Confirmar retiro" })).toBeEnabled();
  });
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

  it("conserva el total de la colección al mostrar y buscar cortes", () => {
    withCortes(Array.from({ length: 60 }, (_, index) => corte(
      `c_count_${index}`,
      index < 4 ? "2026-11-29" : "2026-11-28",
      `2026-11-${index < 4 ? "30" : "29"}T${String(index % 24).padStart(2, "0")}:00:00.000Z`,
    )));
    mount();
    openCortes();

    expect(screen.getByText("60 cortes")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Buscar por fecha, pieza o estado"), { target: { value: "29 nov 2026" } });
    expect(screen.getByText("4 de 60 cortes")).toBeInTheDocument();
  });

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
    const ids = [...document.querySelectorAll("tbody tr[id^='cut-row-']")].map((row) => row.id);
    expect(ids).toEqual(["cut-row-c_26", "cut-row-c_20"]);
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
    fireEvent.change(screen.getByLabelText("Buscar por fecha, pieza o estado"), { target: { value: "perfume" } });
    expect(document.getElementById("cut-row-c_perfume")).toBeTruthy();
    expect(document.getElementById("cut-row-c_cartera")).toBeNull();
    fireEvent.change(screen.getByLabelText("Buscar por fecha, pieza o estado"), { target: { value: "" } });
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
