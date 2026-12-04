// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "../../design-system";
import { MonthlyCloseScreen } from "./MonthlyCloseScreen";
import type { LooseExpense, Order, OrderPayment, PointOperation, PointOfSale } from "../../types";
import { monthlyClose } from "../../lib/monthlyClose";
import { collectionsSourcesFingerprint } from "../../lib/closeAuthorization";

// #129 stage: the read-only preview renders the monthly close from the store's
// own data — the $500/$150/$350 contract case must read correctly on screen.

const mocks = vi.hoisted(() => ({
  state: {
    orders: [] as Order[],
    expenses: [] as LooseExpense[],
    pointOperations: [] as PointOperation[],
    points: [] as PointOfSale[],
  },
  activeStore: { id: "s1", name: "Tienda", type: "inventory_tiered" },
  loadOrderPaymentsDocs: vi.fn(),
  draftOwnerId: undefined as string | undefined,
  loadLatestClose: vi.fn(async () => null as unknown),
  loadCloseReconciliation: vi.fn(async () => null as unknown),
  loadStoreProfitDistributions: vi.fn(async () => [] as unknown),
  saveCloseReconciliation: vi.fn(async (doc_: unknown) => doc_),
  authorizeMonthlyClose: vi.fn(),
}));
vi.mock("../../app/StoreProvider", () => ({ useStore: () => ({ state: mocks.state, activeStore: mocks.activeStore, stateStatus: "ready", draftOwnerId: mocks.draftOwnerId ?? "u_owner" }) }));
vi.mock("../../app/firebase/firestoreData", () => ({
  loadOrderPaymentsDocs: mocks.loadOrderPaymentsDocs,
  loadLatestClose: mocks.loadLatestClose,
  authorizeMonthlyClose: mocks.authorizeMonthlyClose,
  loadCloseReconciliation: mocks.loadCloseReconciliation,
  saveCloseReconciliation: mocks.saveCloseReconciliation,
  loadStoreProfitDistributions: mocks.loadStoreProfitDistributions,
}));

// The CURRENT CDMX month is dynamic; fixtures are built relative to it so the
// suite never breaks at a month boundary. Contract case: delivery THIS month
// ($500 / cost $200), anticipo LAST month ($150), saldo THIS month ($350).
function currentMonthIso(day: number, hourUtc = 12): string {
  const now = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Mexico_City", year: "numeric", month: "2-digit" }).format(new Date());
  const [year, month] = now.split("-").map(Number);
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}T${String(hourUtc).padStart(2, "0")}:00:00.000Z`;
}

const contractOrder: Order = {
  id: "o1",
  storeId: "s1",
  customerId: "c1",
  items: [{ lineId: "l1", productId: "p1", productName: "Aro", quantity: 1, unitPrice: 500, subtotal: 500, cost: 200 }],
  deposit: 0,
  orderStatus: "delivered",
  paymentStatus: "paid",
  createdAt: "2026-10-01T00:00:00.000Z",
  updatedAt: "2026-10-01T00:00:00.000Z",
  deliveries: [{
    id: "d1", orderId: "o1", storeId: "s1",
    deliveredAt: currentMonthIso(10), recordedAt: currentMonthIso(10), by: "u1",
    lines: [{ productId: "p1", quantity: 1 }],
  }],
};

const payments: Record<string, OrderPayment[]> = {
  o1: [
    { id: "pay_now", orderId: "o1", storeId: "s1", method: "cash", kind: "payment", amount: 350, date: currentMonthIso(20).slice(0, 10), createdAt: "", createdBy: "u1" },
  ],
};

beforeEach(() => {
  mocks.state.orders = [contractOrder];
  mocks.state.expenses = [];
  mocks.state.pointOperations = [];
  mocks.state.points = [];
  mocks.loadOrderPaymentsDocs.mockReset().mockResolvedValue(payments);
  mocks.loadLatestClose.mockReset().mockResolvedValue(null);
  mocks.loadCloseReconciliation.mockReset().mockResolvedValue(null);
  mocks.loadStoreProfitDistributions.mockReset().mockResolvedValue([]);
  mocks.saveCloseReconciliation.mockReset().mockImplementation(async (doc_: unknown) => doc_);
  mocks.authorizeMonthlyClose.mockReset().mockResolvedValue({ id: "x", version: 1 });
});

describe("MonthlyCloseScreen (vista previa, solo lectura)", () => {
  it("muestra el cierre del mes vigente con el caso del contrato", async () => {
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    await waitFor(() => expect(mocks.loadOrderPaymentsDocs).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByText("Ventas de productos entregados")).toBeTruthy());
    // Venta $500 / costo −$200 (con signo, contrato #455) / margen $300 / cobros $350.
    expect(screen.getByText("$500.00")).toBeTruthy();
    expect(screen.getByText("−$200.00")).toBeTruthy();
    // Margen y resultado comparten $300 (gastos 0): héroe + 2 filas de fórmula.
    expect(screen.getAllByText("$300.00").length).toBe(3);
    expect(screen.getAllByText("$350.00").length).toBeGreaterThanOrEqual(1); // cifra + grupo de origen
    // Cobros como sección independiente con su chip y su párrafo siempre visible.
    expect(screen.getByText("Por fecha de cobro")).toBeTruthy();
    expect(screen.getByText(/No representa una ganancia adicional/)).toBeTruthy();
    // El héroe del resultado lleva su aviso de no autorización.
    expect(screen.getByText("GANANCIA OPERATIVA ESTIMADA")).toBeTruthy();
    expect(screen.getByText(/todavía no está autorizado para reparto/)).toBeTruthy();
    expect(screen.getAllByText(/Vista preliminar/).length).toBeGreaterThanOrEqual(1);
  });

  it("si falla la carga de cobros, lo explica y marca los cobros como no disponibles (nunca $0 engañoso)", async () => {
    mocks.loadOrderPaymentsDocs.mockReset().mockRejectedValue(new Error("offline"));
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    expect(await screen.findByText(/No se pudieron cargar los cobros/i)).toBeTruthy();
    // La sección de cobros dice «no disponibles» (no un $0.00 engañoso).
    const cobrosCard = screen.getByText(/Dinero recibido durante/).closest("div[class*='rounded']") ?? screen.getByText(/Dinero recibido durante/).parentElement;
    expect(cobrosCard?.textContent).toContain("no disponibles");
    // Las ventas no dependen de los cobros: siguen mostrándose.
    expect(screen.getByText("$500.00")).toBeTruthy();
  });

  it("navega al mes anterior y muestra el anticipo cobrado allí", async () => {
    // Anticipo del mes anterior + entrega de este mes (el contrato).
    const prevIso = currentMonthIso(1);
    const prev = new Date(new Date(prevIso).getTime() - 15 * 24 * 60 * 60 * 1000);
    const prevDate = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Mexico_City", year: "numeric", month: "2-digit", day: "2-digit" }).format(prev);
    mocks.loadOrderPaymentsDocs.mockResolvedValue({
      o1: [
        { id: "pay_prev", orderId: "o1", storeId: "s1", method: "cash", kind: "payment", amount: 150, date: prevDate, createdAt: "", createdBy: "u1" },
      ],
    });
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    await waitFor(() => expect(screen.getByText("Ventas de productos entregados")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Mes anterior" }));
    await waitFor(() => expect(screen.getAllByText("$150.00").length).toBeGreaterThanOrEqual(1)); // cobros del mes anterior (cifra + grupo)
    expect(screen.queryByText("$500.00")).toBeNull(); // sin ventas allá
  });

  it("la cobertura incompleta queda a la vista y avisa que no habilita cierre", async () => {
    // Dos huecos: un entregado legado sin evidencia y una entrega con fecha
    // cuya línea no conoce el costo.
    mocks.state.orders = [
      { ...contractOrder, id: "o_legacy", deliveries: undefined },
      { ...contractOrder, id: "o_nocost", items: [{ lineId: "l1", productId: "p1", productName: "Aro", quantity: 1, unitPrice: 500, subtotal: 500 }] },
    ];
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    await waitFor(() => expect(screen.getByText(/Hay información pendiente de revisar/i)).toBeTruthy());
    // Agrupados por causa con conteo — no feeds de identificadores.
    expect(screen.getByText(/1 pedido entregado sin fecha verificable/)).toBeTruthy();
    expect(screen.getByText(/No podemos determinar a qué mes pertenecen/)).toBeTruthy();
    expect(screen.getByText(/producto vendido sin costo conocido/)).toBeTruthy();
    expect(screen.getByText(/Puede afectar la utilidad/)).toBeTruthy();
    expect(screen.getByText("En revisión")).toBeTruthy();
    // #457: cada causa abre su COLA en la misma tarea (botón «Revisar»).
    const revisarPedidos = screen.getAllByRole("button", { name: "Revisar" })[0];
    fireEvent.click(revisarPedidos);
    expect(screen.getByText("Pedidos entregados sin fecha")).toBeTruthy();
    expect(screen.getByText(/por revisar/)).toBeTruthy();
    expect(screen.getByText(/1 pedido entregado sin fecha verificable/)).toBeTruthy();
  });
});

describe("#129 r2 — devoluciones de revisión", () => {
  const NOW = "2026-11-14T10:00:00.000Z";
  const baseOrder = (id: string, extra: Partial<Order> = {}): Order => ({
    id, storeId: "s1", customerId: "c1",
    items: [{ lineId: "L1", productId: "p1", productName: "Aro", quantity: 1, unitPrice: 300, subtotal: 300, cost: 100 }],
    deposit: 0, orderStatus: "confirmed", paymentStatus: "unpaid",
    createdAt: NOW, updatedAt: NOW, ...extra,
  });
  const paidBeforeDelivery = baseOrder("o_paid", { paymentsReceivedCents: 20000, paymentStatus: "partial" });
  // #636: el cobro cae «durante el mes en curso» que mira la pantalla —
  // derivado del calendario real para no clavar noviembre.
  const pay = (id: string, amount: number) => ({ id, orderId: "o_paid", storeId: "s1", date: currentMonthIso(5).slice(0, 10), method: "cash", kind: "payment", amount, createdAt: NOW, createdBy: "u1" });

  it("un abono registrado antes de la entrega (sin entregas ni anticipo) SÍ entra en Cobros del mes", async () => {
    mocks.state.orders = [paidBeforeDelivery];
    mocks.loadOrderPaymentsDocs.mockClear().mockResolvedValue({ o_paid: [pay("pay_before", 200)] });
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    await waitFor(() => expect(screen.getByText(/Dinero recibido durante/)).toBeTruthy());
    expect(mocks.loadOrderPaymentsDocs).toHaveBeenCalledWith(["o_paid"]);
    await waitFor(() => expect(screen.getAllByText("$200.00").length).toBeGreaterThanOrEqual(1));
  });

  it("fecha de entrega corrupta degrada la fila sin tumbar la vista (monto NaN se coerce vía orderItems)", async () => {
    const bad = baseOrder("o_bad", {
      orderStatus: "delivered",
      items: [{ lineId: "L1", productId: "p1", productName: "Aro", quantity: 1, unitPrice: Number.NaN, subtotal: 0 }],
      deliveries: [{ id: "d1", orderId: "o_bad", storeId: "s1", deliveredAt: "fecha-rota", recordedAt: NOW, by: "u1", lines: [{ productId: "p1", quantity: 1 }] }],
      paymentsReceivedCents: 15000,
    });
    mocks.state.orders = [bad];
    mocks.loadOrderPaymentsDocs.mockClear().mockResolvedValue({});
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    await waitFor(() => expect(screen.getByText("Ventas de productos entregados")).toBeTruthy());
    // La vista sigue viva; la causa dañada queda agrupada y contada.
    expect(screen.getByText(/1 pedido con datos no interpretables/)).toBeTruthy();
    expect(screen.getByText(/impide leer este pedido/)).toBeTruthy();
  });

  it("pieza entregada cuya línea ya no existe queda VISIBLE en cobertura", async () => {
    const staleLine = baseOrder("o_stale", {
      orderStatus: "delivered",
      items: [],
      deliveries: [{ id: "d1", orderId: "o_stale", storeId: "s1", deliveredAt: currentMonthIso(5).slice(0, 10), recordedAt: NOW, by: "u1", lines: [{ productId: "p1", quantity: 1 }] }],
    });
    mocks.state.orders = [staleLine];
    mocks.loadOrderPaymentsDocs.mockClear().mockResolvedValue({});
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    await waitFor(() => expect(screen.getByText(/Hay información pendiente de revisar/i)).toBeTruthy());
    // La pieza queda a la vista como fila agrupada con su conteo.
    expect(screen.getByText(/1 pieza entregada que ya no está en el pedido/)).toBeTruthy();
    expect(screen.getByText(/La evidencia de entrega se conserva/)).toBeTruthy();
  });
});

describe("#455 estados del contrato", () => {
  it("resultado negativo: el héroe dice PÉRDIDA OPERATIVA ESTIMADA, sin verde", async () => {
    // Venta $300 con costo $500 → resultado −$200.
    const losing: Order = {
      ...contractOrder,
      items: [{ lineId: "l1", productId: "p1", productName: "Aro", quantity: 1, unitPrice: 300, subtotal: 300, cost: 500 }],
    };
    mocks.state.orders = [losing];
    mocks.loadOrderPaymentsDocs.mockClear().mockResolvedValue({});
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    await waitFor(() => expect(screen.getByText("PÉRDIDA OPERATIVA ESTIMADA")).toBeTruthy());
    expect(screen.getByText("−$200.00")).toBeTruthy();
  });

  it("sin pendientes: estado sobrio, sin contenedor de advertencia vacío", async () => {
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    await waitFor(() => expect(screen.getByText("Ventas de productos entregados")).toBeTruthy());
    expect(screen.getByText(/Sin pendientes detectados para este periodo/)).toBeTruthy();
    expect(screen.queryByText(/Hay información pendiente/)).toBeNull();
  });
});

describe("#456 — drilldowns trazables", () => {
  it("clic en Ventas abre «¿De dónde salen estas $X?» con la fila trazable y la suma que cuadra", async () => {
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    await waitFor(() => expect(screen.getByText("Ventas de productos entregados")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Ver de dónde salen estos $500.00" }));
    expect(screen.getByText(/¿De dónde salen estas \$500\.00\?/)).toBeTruthy();
    expect(screen.getByText("#O1")).toBeTruthy();
    expect(screen.getByText(/Venta entregada · Aro/)).toBeTruthy();
    expect(screen.getByText(/1 movimiento incluido/)).toBeTruthy();
    expect(screen.getByText(/cuadra con la cifra del panel/)).toBeTruthy();
    // Búsqueda por folio encuentra la fila; por texto ajeno la vacía.
    fireEvent.change(screen.getByLabelText(/Buscar por folio/), { target: { value: "#O1" } });
    expect(screen.getByText("#O1")).toBeTruthy();
    expect(screen.getByText(/Venta entregada · Aro/)).toBeTruthy();
  });

  it("clic en Cobros abre el detalle con grupos de origen y los excluidos por verificar", async () => {
    // Un cobro sin fecha: queda fuera del total y listado con causa.
    mocks.loadOrderPaymentsDocs.mockReset().mockResolvedValue({
      ...payments,
      o1: [...payments.o1, { id: "no_date", orderId: "o1", storeId: "s1", method: "cash", kind: "payment", amount: 90, date: "", createdAt: "", createdBy: "u1" }],
    });
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    await waitFor(() => expect(screen.getByRole("button", { name: /Dinero recibido durante/ })).toBeTruthy());
    // La tarjeta ya muestra los grupos de origen que reconcilian.
    expect(screen.getByText(/Liquidaciones del mes/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Dinero recibido durante/ }));
    expect(screen.getByText(/¿De dónde salen estos \$350\.00\?/)).toBeTruthy();
    expect(screen.getByText(/1 por verificar/)).toBeTruthy();
    expect(screen.getByText(/Fuera del total/)).toBeTruthy();
    expect(screen.getByText(/sin fecha verificable/)).toBeTruthy();
  });

  it("costo faltante y resultado positivo: tono NEUTRO (nunca verde con estimación indeterminada)", async () => {
    mocks.state.orders = [{
      ...contractOrder,
      items: [{ lineId: "l1", productId: "p1", productName: "Aro", quantity: 1, unitPrice: 500, subtotal: 500 }],
    }];
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    const hero = await screen.findByText("GANANCIA OPERATIVA ESTIMADA");
    const heroCard = hero.closest("div")!;
    const amount = heroCard.querySelector(".serif-display")!;
    expect(amount.className).not.toContain("text-success");
    expect(amount.className).toContain("text-ink");
  });

  it("costo faltante: el héroe se etiqueta «Estimación incompleta»", async () => {
    mocks.state.orders = [{
      ...contractOrder,
      items: [{ lineId: "l1", productId: "p1", productName: "Aro", quantity: 1, unitPrice: 500, subtotal: 500 }],
    }];
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    await waitFor(() => expect(screen.getByText("Estimación incompleta")).toBeTruthy());
  });

  it("cientos de movimientos: carga progresiva y totales siempre visibles", async () => {
    const many = Array.from({ length: 120 }, (_, i) => ({
      id: `o${i}`, storeId: "s1", customerId: "c1",
      items: [{ lineId: `l${i}`, productId: "p1", productName: `Pieza ${i}`, quantity: 1, unitPrice: 100, subtotal: 100, cost: 40 }],
      deposit: 0, orderStatus: "delivered", paymentStatus: "paid", createdAt: "", updatedAt: "",
      deliveries: [{ id: `d${i}`, orderId: `o${i}`, storeId: "s1", deliveredAt: currentMonthIso(10 + (i % 10)), recordedAt: "", by: "u1", lines: [{ productId: "p1", quantity: 1 }] }],
    } as unknown as Order));
    mocks.state.orders = many;
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    const ventasRow = await screen.findByRole("button", { name: "Ver de dónde salen estos $12,000.00" });
    fireEvent.click(ventasRow);
    expect(screen.getByText(/Mostrar más/)).toBeTruthy();
    // El total reconciliado está visible sin abrir el resto.
    expect(screen.getByText(/120 movimientos incluidos/)).toBeTruthy();
    expect(screen.getByText("Suma del detalle")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Mostrar más/ }));
    expect(screen.queryByText(/Mostrar más/)).toBeNull(); // todo cargado
  });
});

describe("#457 — colas de revisión", () => {
  const withGaps = () => {
    mocks.state.orders = [
      { ...contractOrder, id: "order_d1", deliveries: undefined, orderStatus: "delivered" },
      { ...contractOrder, id: "order_d2", deliveries: undefined, orderStatus: "delivered" },
      { ...contractOrder, id: "order_nc", items: [{ lineId: "l1", productId: "p1", productName: "Aro", quantity: 1, unitPrice: 500, subtotal: 500 }] },
    ];
    mocks.loadOrderPaymentsDocs.mockReset().mockResolvedValue({
      order_nc: [{ id: "nd", orderId: "order_nc", storeId: "s1", date: "", method: "cash", kind: "payment", amount: 170, createdAt: "", createdBy: "u1" }],
    });
  };

  it("la cola de pedidos sin fecha: conteo honesto («por determinar», no un 0 falso), búsqueda y acción por fila", async () => {
    withGaps();
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    await screen.findByText(/Hay información pendiente de revisar/i);
    fireEvent.click(screen.getAllByRole("button", { name: "Revisar" })[0]);
    expect(screen.getByText("Pedidos entregados sin fecha")).toBeTruthy();
    expect(screen.getByText(/2 por revisar/)).toBeTruthy();
    expect(screen.getByText(/2 con periodo por determinar/)).toBeTruthy();
    expect(screen.getByText(/desconocido, no «fuera del mes»/)).toBeTruthy();
    // Cada fila habla humano y lleva su acción al origen.
    expect(screen.getAllByText(/Ver este pedido/).length).toBeGreaterThanOrEqual(2); // deep link
    fireEvent.change(screen.getByLabelText(/Buscar por folio, clienta o producto/), { target: { value: "zzz-ajeno" } });
    expect(screen.getByText(/Sin registros con esos criterios/)).toBeTruthy();
  });

  it("la cola de cobros sin fecha ahora SÍ se abre (antes quedaba informativa)", async () => {
    withGaps();
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    await screen.findByText(/Hay información pendiente de revisar/i);
    // La fila de cobros es la segunda causa con botón Revisar.
    fireEvent.click(screen.getAllByRole("button", { name: "Revisar" })[1]);
    expect(screen.getByText("Cobros sin fecha")).toBeTruthy();
    expect(screen.getByText(/Cobro sin fecha verificable/)).toBeTruthy();
    expect(screen.getAllByText(/\$170\.00/).length).toBeGreaterThanOrEqual(1); // fila de la cola
  });

  it("la cola de costo muestra producto y piezas, con acción «Ver producto»", async () => {
    withGaps();
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    await screen.findByText(/Hay información pendiente de revisar/i);
    fireEvent.click(screen.getAllByRole("button", { name: "Revisar" })[2]);
    expect(screen.getByText("Productos sin costo")).toBeTruthy();
    expect(screen.getByText(/Aro ×1/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Ver producto" })).toBeTruthy();
  });
});

describe("#458 — cierre oficial", () => {
  it("mes en curso: «El mes aún no termina» y SIN botón de cerrar aunque todo cuadre", async () => {
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    await waitFor(() => expect(screen.getByText("Revisión antes de cerrar")).toBeTruthy());
    expect(screen.getByText(/El mes aún no termina/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Cerrar / })).toBeNull();
  });

  it("mes pasado con pendientes: razones humanas con su «Revisar …», sin CTA", async () => {
    const gaps = { ...contractOrder, id: "og", deliveries: undefined, orderStatus: "delivered" } as unknown as Order;
    mocks.state.orders = [gaps];
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    fireEvent.click(await screen.findByRole("button", { name: "Mes anterior" }));
    await waitFor(() => expect(screen.getByText(/Faltan fechas de entrega verificables/)).toBeTruthy());
    expect(screen.getByRole("button", { name: /Revisar pedidos/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Cerrar /i })).toBeNull();
  });

  it("mes pasado íntegro y dueña: CTA → diálogo con resumen en centavos → confirmación idempotente y sello", async () => {
    mocks.draftOwnerId = "u_owner";
    (mocks.activeStore as { ownerUid?: string }).ownerUid = "u_owner";
    // Dueña y mes anterior limpio: montar directo en el mes anterior.
    window.history.replaceState({}, "", "/");
    cleanup();
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    await screen.findByText("Revisión antes de cerrar");
    // El mes actual está en curso: usar el botón Cerrar del mes anterior no
    // aplica aquí; validamos el flujo en el mes anterior navegando.
    fireEvent.click(screen.getByRole("button", { name: "Mes anterior" }));
    await waitFor(() => expect(screen.getByRole("button", { name: /Cerrar / })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: /Cerrar / }));
    expect(screen.getByText(/Confirmar cierre de/)).toBeTruthy();
    expect(screen.getByText(/fija una versión inmutable del periodo a tu nombre/)).toBeTruthy();
    // Tras autorizar, la recarga del periodo devuelve el snapshot sellado.
    const sealedSnapshot = {
      id: "s1__oct__v1", storeId: "s1", period: "2026-10", version: 1,
      authorizedByUid: "u_owner", authorizedAt: "2026-12-01T10:00:00.000Z",
      totals: { operatingResultCents: 0 },
    };
    mocks.loadLatestClose.mockResolvedValue(sealedSnapshot);
    fireEvent.click(screen.getByRole("button", { name: "Confirmar cierre" }));
    await waitFor(() => expect(mocks.authorizeMonthlyClose).toHaveBeenCalledTimes(1));
    const snapshot = mocks.authorizeMonthlyClose.mock.calls[0][0];
    expect(snapshot.version).toBe(1);
    expect(snapshot.authorizedByUid).toBe("u_owner");
    expect(typeof snapshot.totals.operatingResultCents).toBe("number"); // totales del periodo (0 es válido sin ventas)
    // Sello de versión autorizada.
    await waitFor(() => expect(screen.getByText(/versión 1/)).toBeTruthy());
  });

  it("no es la dueña: puede consultar, sin CTA y con el texto que lo explica", async () => {
    mocks.draftOwnerId = "u_someone_else";
    cleanup();
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    await screen.findByText("Revisión antes de cerrar");
    fireEvent.click(screen.getByRole("button", { name: "Mes anterior" }));
    await waitFor(() => expect(screen.getByText(/Solo la dueña de la tienda puede confirmar/)).toBeTruthy());
    expect(screen.queryByRole("button", { name: /Cerrar / })).toBeNull();
  });

  it("mes YA cerrado: sello con versión y enlace a reparto; sin CTA doble", async () => {
    mocks.draftOwnerId = "u_owner";
    mocks.loadLatestClose.mockReset().mockResolvedValue({
      id: "s1__prev__v1", storeId: "s1", period: "2026-10", version: 1,
      authorizedByUid: "u_owner", authorizedAt: "2026-11-02T10:00:00.000Z",
      totals: { operatingResultCents: 25000 },
    });
    cleanup();
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    fireEvent.click(await screen.findByRole("button", { name: "Mes anterior" }));
    await waitFor(() => expect(screen.getAllByText(/Cerrado/).length).toBeGreaterThanOrEqual(1)); // sello + subtítulo
    expect(screen.getByText(/versión 1/)).toBeTruthy();
    expect(screen.getByRole("button", { name: /Ir a reparto de utilidades/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Cerrar / })).toBeNull();
  });
});

describe("#594 — el cierre sella la revisión que se vio en la vista previa", () => {
  const PREV_MONTH = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Mexico_City", year: "numeric", month: "2-digit" })
    .format(new Date(new Date(currentMonthIso(1)).getTime() - 15 * 24 * 60 * 60 * 1000));

  function asOwnerOfLastMonth(pointOperations: PointOperation[] = []) {
    mocks.draftOwnerId = "u_owner";
    (mocks.activeStore as { ownerUid?: string }).ownerUid = "u_owner";
    mocks.state.points = [{ id: "s1__mostrador", storeId: "s1", name: "Mostrador", active: true, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" }];
    mocks.state.pointOperations = pointOperations;
    window.history.replaceState({}, "", "/");
    cleanup();
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
  }

  const lastMonthCut = (id: string, status: PointOperation["status"] = "pendiente_de_cobro"): PointOperation => ({
    id, storeId: "s1", pointId: "s1__mostrador", kind: "corte", confirmedBy: "u_owner", confirmedAt: "2026-10-10T12:00:00.000Z",
    status, effectiveDate: `${PREV_MONTH}-10`,
    totals: { grossSaleCents: 136000, commissionCents: 27200, netCents: 108800, soldCostCents: 90000, pendingCostUnits: 0, writeOffCostCents: 0, writeOffPendingUnits: 0, resultCents: 18800, remainingUnits: 7 },
  });

  async function confirmLastMonthClose() {
    fireEvent.click(await screen.findByRole("button", { name: "Mes anterior" }));
    await waitFor(() => expect(screen.getByRole("button", { name: /Cerrar / })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: /Cerrar / }));
    const dialog = screen.getByRole("dialog", { name: /Confirmar cierre de/ });
    fireEvent.click(within(dialog).getByRole("button", { name: "Confirmar cierre" }));
    return dialog;
  }

  it("la autorización lleva los cortes y cobros que la vista previa mostró", async () => {
    const reviewed: PointOperation[] = [
      lastMonthCut("corte_nov_a"),
      { id: "cobro_a", storeId: "s1", pointId: "s1__mostrador", kind: "cobro", confirmedBy: "u_owner", confirmedAt: "2026-10-12T12:00:00.000Z", corteId: "corte_nov_a", amountCents: 108800, method: "cash", date: `${PREV_MONTH}-12` },
    ];
    asOwnerOfLastMonth(reviewed);

    await confirmLastMonthClose();

    await waitFor(() => expect(mocks.authorizeMonthlyClose).toHaveBeenCalledTimes(1));
    expect(mocks.authorizeMonthlyClose.mock.calls[0][1]).toBe(reviewed);
  });

  it("el detalle de ventas usa una referencia legible y oculta IDs internos de cortes", async () => {
    asOwnerOfLastMonth([lastMonthCut("corte_id_interno_123")]);
    fireEvent.click(await screen.findByRole("button", { name: "Mes anterior" }));
    await waitFor(() => expect(screen.getByText("Ventas de productos entregados")).toBeTruthy());
    fireEvent.click(screen.getByText("Ventas de productos entregados").closest("button")!);
    const detail = await screen.findByRole("dialog");
    expect(within(detail).getByText(/Corte del/)).toBeInTheDocument();
    expect(within(detail).queryByText(/corte_id_interno_123/)).toBeNull();
    expect(within(detail).getByLabelText(/Buscar por folio/)).toBeInTheDocument();
  });

  it("si cambió un corte o cobro del periodo, cierra la confirmación y lo anuncia para revisar los importes", async () => {
    asOwnerOfLastMonth([lastMonthCut("corte_nov_a")]);
    mocks.authorizeMonthlyClose.mockRejectedValueOnce(Object.assign(
      new Error("Cambió un corte o cobro de este periodo. Revisa los importes antes de confirmar el cierre."),
      { name: "PointCloseConflict" }
    ));

    await confirmLastMonthClose();

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Cambió un corte o cobro de este periodo. Revisa los importes antes de confirmar el cierre.");
    // The confirmation closes so the preview and its amounts are back in view, ready to be reviewed again.
    await waitFor(() => expect(screen.queryByRole("dialog", { name: /Confirmar cierre de/ })).toBeNull());
    expect(screen.getByRole("button", { name: /Cerrar / })).toBeTruthy();
  });

  it("un rechazo que no es de revisión se lee dentro de la confirmación, que sigue abierta", async () => {
    asOwnerOfLastMonth();
    mocks.authorizeMonthlyClose.mockRejectedValueOnce(new Error("offline"));

    const dialog = await confirmLastMonthClose();

    expect(await within(dialog).findByRole("alert")).toHaveTextContent("No se pudo autorizar el cierre. Revisa tu conexión; si persiste, verifica que eres la dueña de la tienda.");
    expect(screen.getByRole("button", { name: "Confirmar cierre" })).toBeEnabled();
  });
});

describe("#631 — conciliación de cobros por medio", () => {
  beforeEach(() => {
    (mocks.activeStore as { ownerUid?: string }).ownerUid = "u_owner";
  });
  afterEach(() => {
    delete (mocks.activeStore as { ownerUid?: string }).ownerUid;
  });

  it("la dueña captura lo observado, ve la diferencia pendiente y guarda la conciliación", async () => {
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    await waitFor(() => expect(screen.getByText("Conciliación de cobros")).toBeTruthy());
    // Los dos medios del cotejo están presentes con su registrado del contrato ($350 efectivo).
    expect(screen.getByText("Efectivo")).toBeTruthy();
    expect(screen.getByText("Transferencia")).toBeTruthy();
    expect(screen.getAllByText("$350.00").length).toBeGreaterThanOrEqual(1);
    // Captura lo observado en efectivo: $300 → diferencia −$50 pendiente.
    const efectivo = screen.getByLabelText("Observado (efectivo)");
    fireEvent.change(efectivo, { target: { value: "300" } });
    expect(await screen.findByText(/diferencia −\$50\.00/i)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Guardar conciliación" }));
    await waitFor(() => expect(mocks.saveCloseReconciliation).toHaveBeenCalledTimes(1));
    const saved = mocks.saveCloseReconciliation.mock.calls[0][0] as { observed?: { cashCents?: number }; revision: number };
    expect(saved.observed).toEqual({ cashCents: 30000 });
    expect(saved.revision).toBe(0);
  });

  it("un cargo personal y una transferencia de reparto se anotan y viajan en el guardado", async () => {
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    await waitFor(() => expect(screen.getByText("Cargo personal de la tarjeta")).toBeTruthy());
    fireEvent.change(screen.getAllByLabelText("Importe")[0], { target: { value: "450" } });
    fireEvent.change(screen.getByLabelText("Motivo"), { target: { value: "Compra personal" } });
    fireEvent.click(screen.getAllByRole("button", { name: "Agregar" })[0]);
    expect(await screen.findByText(/fuera de gastos de tienda — Compra personal/)).toBeTruthy();
    fireEvent.change(screen.getAllByLabelText("Importe")[1], { target: { value: "1500" } });
    fireEvent.click(screen.getAllByRole("button", { name: "Agregar" })[1]);
    expect(await screen.findByText(/de un reparto previo/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Guardar conciliación" }));
    await waitFor(() => expect(mocks.saveCloseReconciliation).toHaveBeenCalledTimes(1));
    const saved = mocks.saveCloseReconciliation.mock.calls[0][0] as {
      personalCardCharges?: Array<{ amountCents: number; motive: string }>;
      priorDistributionTransfers?: Array<{ amountCents: number }>;
    };
    expect(saved.personalCardCharges).toEqual([expect.objectContaining({ amountCents: 45000, motive: "Compra personal" })]);
    expect(saved.priorDistributionTransfers).toEqual([expect.objectContaining({ amountCents: 150000 })]);
  });

  it("guarda por separado el total del estado compartido y la parte identificada como negocio", async () => {
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    await waitFor(() => expect(screen.getByText("Estado de la tarjeta compartida")).toBeTruthy());
    fireEvent.change(screen.getByLabelText("Total del estado compartido (opcional)"), { target: { value: "2000" } });
    fireEvent.change(screen.getByLabelText("Negocio en el estado (opcional)"), { target: { value: "800" } });
    fireEvent.click(screen.getByRole("button", { name: "Guardar conciliación" }));
    await waitFor(() => expect(mocks.saveCloseReconciliation).toHaveBeenCalledTimes(1));
    const saved = mocks.saveCloseReconciliation.mock.calls[0][0] as {
      cardStatement?: { sharedCents?: number; businessCents?: number };
    };
    expect(saved.cardStatement).toEqual(expect.objectContaining({ sharedCents: 200000, businessCents: 80000, confirmedBy: "u_owner" }));
    expect(typeof (saved.cardStatement as Record<string, unknown>).confirmedAt).toBe("string");
  });

  it("rechaza importes negativos del estado compartido antes de guardar", async () => {
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    await waitFor(() => expect(screen.getByText("Estado de la tarjeta compartida")).toBeTruthy());
    fireEvent.change(screen.getByLabelText("Total del estado compartido (opcional)"), { target: { value: "-1" } });
    fireEvent.click(screen.getByRole("button", { name: "Guardar conciliación" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(/no pueden ser negativos/i);
    expect(mocks.saveCloseReconciliation).not.toHaveBeenCalled();
  });

  it("rechaza fracciones menores al centavo en el estado de cuenta", async () => {
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    await waitFor(() => expect(screen.getByText("Estado de la tarjeta compartida")).toBeTruthy());
    fireEvent.change(screen.getByLabelText("Negocio en el estado (opcional)"), { target: { value: "1.005" } });
    fireEvent.click(screen.getByRole("button", { name: "Guardar conciliación" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(/máximo dos decimales/i);
    expect(mocks.saveCloseReconciliation).not.toHaveBeenCalled();
  });

  it("guarda la fecha límite del ciclo con historial de valor anterior, actor y momento", async () => {
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    const dueDate = await screen.findByLabelText("Fecha límite de pago (del estado de cuenta)");
    fireEvent.change(dueDate, { target: { value: "2026-12-15" } });
    fireEvent.click(screen.getByRole("button", { name: "Guardar conciliación" }));
    await waitFor(() => expect(mocks.saveCloseReconciliation).toHaveBeenCalledTimes(1));
    const saved = mocks.saveCloseReconciliation.mock.calls[0][0] as { cardStatement?: { dueDate?: string; dueDateHistory?: Array<Record<string, unknown>> } };
    expect(saved.cardStatement?.dueDate).toBe("2026-12-15");
    expect(saved.cardStatement?.dueDateHistory?.[0]).toEqual(expect.objectContaining({
      event: "due_date_changed", previousDueDate: null, nextDueDate: "2026-12-15", changedBy: "u_owner",
    }));
    expect(typeof saved.cardStatement?.dueDateHistory?.[0].changedAt).toBe("string");
  });

  it("muestra la fecha confirmada y no la retira al guardar un campo vacío sin acción explícita", async () => {
    mocks.loadCloseReconciliation.mockResolvedValue({
      id: "s1__current", storeId: "s1", period: "current", revision: 1,
      cardStatement: { businessCents: 70000, dueDate: "2026-12-15" }, updatedBy: "u_owner", updatedAt: "",
    } as never);
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    const dueDate = await screen.findByLabelText("Fecha límite de pago (del estado de cuenta)");
    fireEvent.change(dueDate, { target: { value: "" } });
    expect(await screen.findByText(/Fecha límite confirmada:/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Guardar conciliación" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/acción explícita de retiro/i);
    expect(mocks.saveCloseReconciliation).not.toHaveBeenCalled();
  });

  it("retira importes solo con motivo y confirmación, dejando historial sin saldo cero", async () => {
    mocks.loadCloseReconciliation.mockResolvedValue({
      id: "s1__current", storeId: "s1", period: "current", revision: 4,
      cardStatement: { sharedCents: 80000, businessCents: 70000, dueDate: "2026-12-15" }, updatedBy: "u_owner", updatedAt: "",
    } as never);
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    expect(await screen.findByText(/Confirmado actualmente: compartido \$800\.00 · negocio \$700\.00/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Retirar confirmación de importes" }));
    const confirm = screen.getByRole("button", { name: "Confirmar retiro" });
    expect(confirm).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Motivo del retiro"), { target: { value: "El estado pertenecía a otra cuenta" } });
    fireEvent.click(confirm);
    await waitFor(() => expect(mocks.saveCloseReconciliation).toHaveBeenCalledTimes(1));
    const saved = mocks.saveCloseReconciliation.mock.calls[0][0] as { cardStatement?: Record<string, unknown> };
    expect(saved.cardStatement).not.toHaveProperty("sharedCents");
    expect(saved.cardStatement).not.toHaveProperty("businessCents");
    expect(saved.cardStatement).toEqual(expect.objectContaining({ dueDate: "2026-12-15" }));
    expect(saved.cardStatement?.confirmationRetirements).toEqual([expect.objectContaining({
      event: "statement_confirmation_retired", previousSharedCents: 80000, previousBusinessCents: 70000,
      previousConfirmedBy: "u_owner", previousConfirmedAt: "",
      reason: "El estado pertenecía a otra cuenta", retiredBy: "u_owner",
    })]);
    expect(typeof (saved.cardStatement?.confirmationRetirements as Array<Record<string, unknown>>)[0].retiredAt).toBe("string");
  });

  it("vaciar los importes y guardar conserva la confirmación activa y la muestra aparte", async () => {
    mocks.loadCloseReconciliation.mockResolvedValue({
      id: "s1__current", storeId: "s1", period: "current", revision: 1,
      cardStatement: { sharedCents: 80000, businessCents: 70000 }, updatedBy: "u_owner", updatedAt: "",
    } as never);
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    fireEvent.change(await screen.findByLabelText("Total del estado compartido (opcional)"), { target: { value: "" } });
    fireEvent.change(screen.getByLabelText("Negocio en el estado (opcional)"), { target: { value: "" } });
    expect(await screen.findByText(/Confirmado actualmente: compartido \$800\.00 · negocio \$700\.00/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Guardar conciliación" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/confirmados siguen vigentes/i);
    expect(mocks.saveCloseReconciliation).not.toHaveBeenCalled();
  });

  it("quitar vencimiento requiere motivo y registra el cambio sin alterar el importe de negocio", async () => {
    mocks.loadCloseReconciliation.mockResolvedValue({
      id: "s1__current", storeId: "s1", period: "current", revision: 2,
      cardStatement: { businessCents: 70000, dueDate: "2026-12-15" }, updatedBy: "u_owner", updatedAt: "",
    } as never);
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    await screen.findByLabelText("Fecha límite de pago (del estado de cuenta)");
    fireEvent.click(await screen.findByRole("button", { name: "Quitar fecha confirmada" }));
    const confirm = screen.getByRole("button", { name: "Confirmar retiro" });
    expect(confirm).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Motivo del retiro"), { target: { value: "La fecha del estado cambió" } });
    fireEvent.click(confirm);
    fireEvent.click(screen.getByRole("button", { name: "Guardar conciliación" }));
    await waitFor(() => expect(mocks.saveCloseReconciliation).toHaveBeenCalledTimes(1));
    const saved = mocks.saveCloseReconciliation.mock.calls[0][0] as { cardStatement?: { businessCents?: number; dueDate?: string; dueDateHistory?: Array<Record<string, unknown>> } };
    expect(saved.cardStatement?.businessCents).toBe(70000);
    expect(saved.cardStatement?.dueDate).toBeUndefined();
    expect(saved.cardStatement?.dueDateHistory?.[0]).toEqual(expect.objectContaining({
      event: "due_date_removed", previousDueDate: "2026-12-15", nextDueDate: null,
      reason: "La fecha del estado cambió", changedBy: "u_owner",
    }));
  });
});

describe("#458 r2 — sellados y divergencia", () => {
  it("estado cerrado muestra los IMPORTES SELLADOS y avisa si el recálculo difiere", async () => {
    mocks.draftOwnerId = "u_owner";
    mocks.loadLatestClose.mockReset().mockResolvedValue({
      id: "s1__prev__v1", storeId: "s1", period: "prev", version: 1,
      authorizedByUid: "u_owner", authorizedAt: "2026-12-02T10:00:00.000Z",
      totals: { salesCents: 100000, costCents: 40000, expensesCents: 10000, operatingResultCents: 50000, collectionsCents: 0 },
    });
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    fireEvent.click(await screen.findByRole("button", { name: "Mes anterior" }));
    await waitFor(() => expect(screen.getByText(/Resultado sellado/)).toBeTruthy());
    expect(screen.getAllByText("$500.00").length).toBeGreaterThanOrEqual(1); // sellado (héroe y fila)
    expect(screen.getByText(/difiere del periodo sellado/)).toBeTruthy();

  });

  it("#620 (QA): la regla de la versión sellada se lee UNA sola vez y los botones de mes miden ≥40 px", async () => {
    mocks.draftOwnerId = "u_owner";
    mocks.loadLatestClose.mockReset().mockResolvedValue({
      id: "s1__prev__v1", storeId: "s1", period: "prev", version: 1,
      authorizedByUid: "u_owner", authorizedAt: "2026-12-02T10:00:00.000Z",
      totals: { salesCents: 100000, costCents: 40000, expensesCents: 10000, operatingResultCents: 50000, collectionsCents: 0 },
    });
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    const prev = await screen.findByRole("button", { name: "Mes anterior" });
    // El control se sirve con objetivo táctil cómodo (ancho mínimo 40 px).
    expect(prev.className).toContain("min-w-10");
    fireEvent.click(prev);
    await waitFor(() => expect(screen.getByText(/Autorizado por/)).toBeTruthy());
    // La regla «nueva versión (#202), nunca editan ésta» aparece UNA vez (la
    // advertencia de divergencia ya no la repite).
    expect(screen.getAllByText(/nunca editan ésta/)).toHaveLength(1);
  });
});

describe("#631 r2 — invalidación al cambiar orígenes y cruce de identidad", () => {
  beforeEach(() => {
    mocks.draftOwnerId = "u_owner";
    (mocks.activeStore as { ownerUid?: string }).ownerUid = "u_owner";
  });
  afterEach(() => {
    delete (mocks.activeStore as { ownerUid?: string }).ownerUid;
    mocks.draftOwnerId = undefined;
  });

  it("una conciliación guardada cuya huella de cobros ya no coincide se declara INVALIDADA y bloquea el cierre", async () => {
    // Revisión guardada sobre otros cobros (huella vieja) — el periodo es
    // limpio, pero la verificación quedó obsoleta: no puede presentarse
    // como íntegra ni habilitar «Cerrar».
    mocks.loadCloseReconciliation.mockResolvedValue({
      id: "s1__2026-10", storeId: "s1", period: "2026-10", revision: 2,
      observed: { cashCents: 30000, transferCents: 0 },
      sourceFingerprint: "fp_de_otros_cobros",
      updatedBy: "u_owner", updatedAt: "2026-11-30T10:00:00.000Z",
    });
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    fireEvent.click(await screen.findByRole("button", { name: "Mes anterior" }));
    expect(await screen.findByText(/Invalidada/)).toBeTruthy();
    expect(screen.getAllByText(/cobros cambiaron despu[eé]s de cotejarse/i).length).toBeGreaterThanOrEqual(2); // aviso + impedimento
    // El impedimento humano reemplaza «Periodo íntegro y verificado» y el CTA.
    expect(screen.queryByText(/Periodo íntegro y verificado/)).toBeNull();
    expect(screen.queryByRole("button", { name: /Cerrar /i })).toBeNull();
  });

  it("#631 QA: al sustituir el cobro por otro con el mismo total se invalida antes de cerrar", async () => {
    const now = currentMonthIso(10).slice(0, 7).split("-").map(Number);
    const previous = new Date(Date.UTC(now[0], now[1] - 2, 8));
    const effectiveDate = previous.toISOString().slice(0, 10);
    const period = effectiveDate.slice(0, 7);
    const oldSource: PointOperation = {
      id: "ad000000000000000000", storeId: "s1", pointId: "s1__p", kind: "cobro",
      confirmedBy: "u_owner", confirmedAt: `${effectiveDate}T12:00:00.000Z`, date: effectiveDate,
      method: "transfer", amountCents: 50000,
    };
    const newSource: PointOperation = { ...oldSource, id: "bE000000000000000000" };
    const oldClose = monthlyClose({
      storeId: "s1", month: { year: previous.getUTCFullYear(), month: previous.getUTCMonth() + 1 },
      orders: [], paymentsByOrder: {}, expenses: [], pointOperations: [oldSource], points: [],
    });
    mocks.state.pointOperations = [newSource];
    mocks.loadCloseReconciliation.mockResolvedValue({
      id: `s1__${period}`, storeId: "s1", period, revision: 1,
      observed: { transferCents: 50000 }, sourceFingerprint: collectionsSourcesFingerprint(oldClose),
      updatedBy: "u_owner", updatedAt: "2026-12-01T12:00:00.000Z",
    });

    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    fireEvent.click(await screen.findByRole("button", { name: "Mes anterior" }));
    expect(await screen.findByText(/Invalidada/)).toBeTruthy();
    expect(screen.queryByText(/Periodo íntegro y verificado/)).toBeNull();
    expect(screen.queryByRole("button", { name: /Cerrar /i })).toBeNull();
  });

  it("el guardado sella la huella de los cobros cotejados y una recarga con esa huella sigue «Guardada»", async () => {
    mocks.loadCloseReconciliation.mockResolvedValue(null);
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    fireEvent.click(await screen.findByRole("button", { name: "Mes anterior" }));
    fireEvent.change(await screen.findByLabelText("Observado (efectivo)"), { target: { value: "300" } });
    fireEvent.click(screen.getByRole("button", { name: "Guardar conciliación" }));
    await waitFor(() => expect(mocks.saveCloseReconciliation).toHaveBeenCalledTimes(1));
    const saved = mocks.saveCloseReconciliation.mock.calls[0][0] as { sourceFingerprint?: string; revision: number };
    expect(typeof saved.sourceFingerprint).toBe("string");
    expect(saved.sourceFingerprint!.length).toBeGreaterThan(0);
    // Recarga con EXACTAMENTE el doc guardado: la revisión sigue vigente.
    mocks.loadCloseReconciliation.mockResolvedValue({ ...saved, revision: 1 }); // el guardado real sella revisión 1
    cleanup();
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    fireEvent.click(await screen.findByRole("button", { name: "Mes anterior" }));
    await waitFor(() => expect(screen.getByText(/Guardada · revisión 1/)).toBeTruthy());
    expect(screen.queryByText(/Invalidada/)).toBeNull();
  });

  it("cambiar de mes durante la carga no permite guardar el contexto anterior bajo la identidad nueva", async () => {
    mocks.loadCloseReconciliation.mockResolvedValueOnce({
      id: "s1__cur", storeId: "s1", period: "cur", revision: 1,
      observed: { cashCents: 99900 },
      sourceFingerprint: "fp_x",
      updatedBy: "u_owner", updatedAt: "2026-11-30T10:00:00.000Z",
    });
    let resolvePrevious: ((value: unknown) => void) | undefined;
    mocks.loadCloseReconciliation.mockImplementationOnce(
      () => new Promise((resolve) => { resolvePrevious = resolve; })
    );
    render(<ToastProvider><MonthlyCloseScreen /></ToastProvider>);
    // El mes en curso cargó su conciliación ($999 observado en efectivo).
    await waitFor(() => expect(screen.getByLabelText("Observado (efectivo)")).toHaveValue("999"));
    fireEvent.click(screen.getByRole("button", { name: "Mes anterior" }));
    // Mientras carga la identidad nueva: sin borradores viejos y sin guardado.
    await waitFor(() => expect(screen.getByLabelText("Observado (efectivo)")).toHaveValue(""));
    const save = screen.getByRole("button", { name: "Guardar conciliación" });
    expect(save).toHaveAttribute("disabled");
    resolvePrevious?.(null);
    await waitFor(() => expect(screen.getByRole("button", { name: "Guardar conciliación" })).not.toHaveAttribute("disabled"));
  });
});
