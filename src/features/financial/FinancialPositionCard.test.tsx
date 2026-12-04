// @vitest-environment jsdom
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { describe, expect, it, beforeEach, vi } from "vitest";
import { ToastProvider } from "../../design-system";
import { FinancialPositionCard } from "./FinancialPositionCard";
import type { LooseExpense, Purchase } from "../../types";
import { loadCloseReconciliations } from "../../app/firebase/firestoreData";

const mocks = vi.hoisted(() => ({
  load: vi.fn(async () => {}),
  register: vi.fn(async () => {}),
  financial: { status: "ready", activatedAt: "2026-11-01T00:00:00.000Z", cardPayments: [] as unknown as import("../../types").CardPayment[] } as { status: "idle" | "loading" | "ready" | "error"; activatedAt?: string; cardPayments: import("../../types").CardPayment[] },
  payments: [] as Array<{ id: string; orderId: string; storeId: string; date?: string; method: "cash"; kind: "payment"; amount: number; amountCents?: number; createdAt: string; createdBy: string }>,
  purchases: [] as Purchase[],
  expenses: [] as LooseExpense[],
  reconciliations: [] as never[],
  loadStoreDistributions: vi.fn(async () => []),
}));

vi.mock("../../app/firebase/firestoreData", () => ({
  loadCloseReconciliations: vi.fn(async () => mocks.reconciliations),
  loadStoreProfitDistributions: mocks.loadStoreDistributions,
}));

vi.mock("../../app/StoreProvider", () => ({
  useStore: () => ({
    state: { purchases: mocks.purchases, expenses: mocks.expenses },
    activeStore: { id: "s1", name: "Luna", type: "inventory_tiered" },
    payments: mocks.payments,
    financial: mocks.financial,
    loadFinancialPosition: mocks.load,
    registerCardPayment: mocks.register,
  }),
}));

const purchase = (extra: Partial<Purchase>): Purchase => ({
  id: "p1", storeId: "s1", date: "2026-11-03", lines: [], subtotal: 0, totalConfirmed: 0,
  createdAt: "", updatedAt: "", ...extra,
}) as Purchase;
const expense = (extra: Partial<LooseExpense>): LooseExpense => ({
  id: "e1", storeId: "s1", amount: 0, date: "2026-11-02", category: "operation", createdAt: "", updatedAt: "", ...extra,
}) as LooseExpense;

beforeEach(() => {
  mocks.financial = { status: "ready", activatedAt: "2026-11-01T00:00:00.000Z", cardPayments: [] };
  mocks.payments = [];
  mocks.purchases = [];
  mocks.expenses = [];
  mocks.reconciliations = [];
  mocks.loadStoreDistributions.mockReset().mockResolvedValue([]);
  vi.mocked(loadCloseReconciliations).mockReset().mockImplementation(async () => mocks.reconciliations as never[]);
  mocks.register.mockClear();
});

describe("FinancialPositionCard (#632 — ciclos de tarjeta y disponibilidad)", () => {
  it("compra a tarjeta con pago parcial: el ciclo muestra negocio, pagado y pendiente; la sugerencia de reparto se restringe", async () => {
    mocks.payments = [{ id: "pay1", orderId: "o1", storeId: "s1", date: "2026-11-10", method: "cash", kind: "payment", amount: 2000, amountCents: 200000, createdAt: "", createdBy: "u" }];
    mocks.purchases = [purchase({ date: "2026-11-03", totalConfirmed: 1000, paymentMethod: "credit_card" })];
    mocks.financial = { status: "ready", activatedAt: "2026-11-01T00:00:00.000Z", cardPayments: [{ id: "cp1", storeId: "s1", date: "2026-11-20", amountCents: 30000, createdAt: "", createdBy: "u" }] };
    render(<ToastProvider><FinancialPositionCard /></ToastProvider>);
    await waitFor(() => expect(screen.getByText(/Ciclos de la tarjeta/)).toBeTruthy());
    // Ciclo noviembre: pendiente $700 (negocio $1,000 − pago $300).
    expect(screen.getByText("pendiente $700.00")).toBeTruthy();
    // Caja $2,000 − pago tarjeta $300 = $1,700; obligación $700 → sugerido $1,000.
    expect(screen.getByText(/para repartir se sugiere hasta/)).toBeTruthy();
    expect(screen.getByText(/Obligación de tarjeta pendiente/)).toBeTruthy();
  });

  it("Inicio reserva una confirmación agregada sin tickets antes de sugerir un reparto", async () => {
    mocks.payments = [{ id: "pay1", orderId: "o1", storeId: "s1", date: "2026-11-10", method: "cash", kind: "payment", amount: 1000, amountCents: 100000, createdAt: "", createdBy: "u" }];
    mocks.reconciliations = [{ id: "s1__2026-10", storeId: "s1", period: "2026-10", cardStatement: { businessCents: 70000 } }] as never[];
    render(<ToastProvider><FinancialPositionCard /></ToastProvider>);

    expect(await screen.findByText(/negocio confirmado \$700\.00/)).toBeTruthy();
    expect(screen.getByText("pendiente $700.00")).toBeTruthy();
    expect(screen.getByText(/para repartir se sugiere hasta/)).toHaveTextContent("$300.00");
  });

  it("no etiqueta como sobrepago el pago de una deuda agregada confirmada sin tickets", async () => {
    mocks.reconciliations = [{ id: "s1__2026-10", storeId: "s1", period: "2026-10", cardStatement: { businessCents: 70000 } }] as never[];
    render(<ToastProvider><FinancialPositionCard /></ToastProvider>);
    fireEvent.click(screen.getByRole("button", { name: "Pago de tarjeta" }));
    fireEvent.change(screen.getByLabelText("Importe"), { target: { value: "700" } });
    expect(await screen.findByRole("button", { name: "Registrar pago" })).toBeEnabled();
    expect(screen.queryByText(/excede el adeudo/i)).toBeNull();
  });

  it("permite dirigir un pago a un ciclo confirmado y envía su referencia de evidencia", async () => {
    mocks.purchases = [
      purchase({ id: "oct", date: "2026-10-10", totalConfirmed: 500, paymentMethod: "credit_card" }),
      purchase({ id: "nov", date: "2026-11-10", totalConfirmed: 500, paymentMethod: "credit_card" }),
    ];
    mocks.reconciliations = [{ id: "s1__2026-11", storeId: "s1", period: "2026-11", cardStatement: { businessCents: 50000 } }] as never[];
    render(<ToastProvider><FinancialPositionCard /></ToastProvider>);
    expect(await screen.findByText(/negocio confirmado \$500\.00/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Pago de tarjeta" }));
    fireEvent.change(screen.getByLabelText("Importe"), { target: { value: "500" } });
    fireEvent.change(await screen.findByRole("combobox"), { target: { value: "2026-11" } });
    fireEvent.change(screen.getByLabelText("Referencia del estado o comprobante"), { target: { value: "Estado de cuenta noviembre" } });
    fireEvent.click(screen.getByRole("button", { name: "Registrar pago" }));
    await waitFor(() => expect(mocks.register).toHaveBeenCalledWith({
      amountCents: 50000, date: expect.any(String), cyclePeriod: "2026-11", cycleEvidence: "Estado de cuenta noviembre",
    }));
  });

  it("muestra por separado el saldo compartido y la parte desconocida, sin cargarla al negocio", async () => {
    mocks.purchases = [purchase({ totalConfirmed: 800, paymentMethod: "credit_card" })];
    mocks.reconciliations = [{
      id: "s1__2026-11", storeId: "s1", period: "2026-11",
      cardStatement: { sharedCents: 200000, businessCents: 80000 },
    }] as never[];

    render(<ToastProvider><FinancialPositionCard /></ToastProvider>);

    expect(await screen.findByText(/estado compartido \$2,000\.00/i)).toBeTruthy();
    expect(screen.getByText(/sin clasificar \$1,200\.00/i)).toBeTruthy();
    expect(screen.getByText("pendiente $800.00")).toBeTruthy();
  });

  it("distingue corte estimado, vencimiento confirmado y fecha efectiva del pago", async () => {
    mocks.purchases = [purchase({ totalConfirmed: 1000, paymentMethod: "credit_card" })];
    mocks.financial = { status: "ready", activatedAt: "2026-11-01T00:00:00.000Z", cardPayments: [{ id: "cp1", storeId: "s1", date: "2026-11-20", amountCents: 30000, createdAt: "", createdBy: "u" }] };
    mocks.reconciliations = [{ id: "s1__2026-11", storeId: "s1", period: "2026-11", cardStatement: { businessCents: 100000, dueDate: "2026-12-05" } }] as never[];
    render(<ToastProvider><FinancialPositionCard /></ToastProvider>);
    expect(await screen.findByText(/Corte nominal: 2026-11 \(estimado\) · Fecha límite: 5 dic 2026/)).toBeTruthy();
    expect(screen.getByText(/pago efectivo 20 nov 2026/)).toBeTruthy();
  });

  it("no presenta caja libre si no se pudieron leer los repartos comprometidos", async () => {
    mocks.payments = [{ id: "pay1", orderId: "o1", storeId: "s1", date: "2026-11-10", method: "cash", kind: "payment", amount: 1000, amountCents: 100000, createdAt: "", createdBy: "u" }];
    mocks.purchases = [purchase({ totalConfirmed: 700, paymentMethod: "credit_card" })];
    mocks.loadStoreDistributions.mockRejectedValueOnce(new Error("offline"));

    render(<ToastProvider><FinancialPositionCard /></ToastProvider>);

    expect(await screen.findByRole("alert")).toHaveTextContent(/no se pudo verificar la disponibilidad/i);
    expect(screen.queryByText(/para repartir se sugiere hasta/i)).toBeNull();
  });
});

describe("FinancialPositionCard (#279 frente 1)", () => {
  it("prueba de aceptación 2: compra $1,000 tarjeta + cobro $2,000 + pago $1,000 → deuda $0, caja $1,000", () => {
    mocks.payments = [{ id: "pay1", orderId: "o1", storeId: "s1", date: "2026-11-10", method: "cash", kind: "payment", amount: 2000, amountCents: 200000, createdAt: "", createdBy: "u" }];
    mocks.purchases = [purchase({ totalConfirmed: 1000, paymentMethod: "credit_card" })];
    mocks.financial = { status: "ready", activatedAt: "2026-11-01T00:00:00.000Z", cardPayments: [{ id: "cp1", storeId: "s1", date: "2026-11-20", amountCents: 100000, createdAt: "", createdBy: "u" }] };
    render(<ToastProvider><FinancialPositionCard /></ToastProvider>);
    expect(screen.getAllByText("$1,000.00").length).toBeGreaterThanOrEqual(1); // caja
    expect(screen.getAllByText("$0.00").length).toBe(2); // deuda tarjeta Y tercero en cero
    expect(screen.getByText(/registradas desde la activación/i)).toBeTruthy();
  });

  it("lo previo a la activación no cuenta: etiqueta de corte visible", () => {
    mocks.purchases = [purchase({ date: "2026-10-15", totalConfirmed: 500, paymentMethod: "credit_card" })];
    render(<ToastProvider><FinancialPositionCard /></ToastProvider>);
    expect(screen.getAllByText("$0.00").length).toBe(3); // caja, tarjeta y tercero: nada previo cuenta
    const cut = screen.getAllByText((_, element) => element?.tagName === "SPAN" && (element.textContent ?? "").startsWith("desde"));
    expect(cut.length).toBeGreaterThanOrEqual(1);
  });

  it("salidas sin forma de pago quedan visibles y fuera de las cifras", () => {
    mocks.expenses = [expense({ amount: 800 })];
    render(<ToastProvider><FinancialPositionCard /></ToastProvider>);
    expect(screen.getByText(/Salidas sin forma de pago/)).toBeTruthy();
  });

  it("registrar un pago de tarjeta llama a la acción con centavos exactos", async () => {
    // Dentro del adeudo ($1,000 tarjeta): un toque registra, sin confirmación
    // de sobre-pago (#279 r3 B2).
    mocks.purchases = [purchase({ id: "pcard0", paymentMethod: "credit_card", totalConfirmed: 1000, lines: [{ lineId: "l1", ticketId: "t1", productId: "x", name: "Pieza", quantity: 1, unitCost: 1000 }], costAllocations: [{ lineId: "l1", merchandiseCents: 100000, supplierAdjustmentCents: 0, sourcingExpenseCents: 0, saleExpenseCents: 0, totalCents: 100000 }], status: "received" })];
    render(<ToastProvider><FinancialPositionCard /></ToastProvider>);
    fireEvent.click(screen.getByRole("button", { name: "Pago de tarjeta" }));
    fireEvent.change(screen.getByLabelText("Importe"), { target: { value: "500" } });
    fireEvent.change(screen.getByLabelText("Fecha"), { target: { value: "2026-11-21" } });
    fireEvent.click(screen.getByRole("button", { name: "Registrar pago" }));
    await waitFor(() => expect(mocks.register).toHaveBeenCalledWith({ amountCents: 50000, date: "2026-11-21" }));
  });

  it("error de carga con reintento, sin cifras inventadas", () => {
    mocks.financial = { status: "error", cardPayments: [] };
    render(<ToastProvider><FinancialPositionCard /></ToastProvider>);
    expect(screen.getByText(/No se pudo cargar la posición/i)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Reintentar" })).toBeTruthy();
    expect(screen.queryByText("$0.00")).toBeNull();
  });
});

describe("#279 r3 B2 — sobre-pago de tarjeta explícito", () => {
  it("un pago MAYOR al adeudo muestra el aviso y exige confirmación antes de registrar", async () => {
    // Adeudo: compra de $1,000 pagada con tarjeta.
    mocks.purchases = [purchase({ id: "pcard", paymentMethod: "credit_card", totalConfirmed: 1000, lines: [{ lineId: "l1", ticketId: "t1", productId: "x", name: "Pieza", quantity: 1, unitCost: 1000 }], costAllocations: [{ lineId: "l1", merchandiseCents: 100000, supplierAdjustmentCents: 0, sourcingExpenseCents: 0, saleExpenseCents: 0, totalCents: 100000 }], status: "received" })];
    render(<ToastProvider><FinancialPositionCard /></ToastProvider>);
    fireEvent.click(screen.getByRole("button", { name: "Pago de tarjeta" }));
    fireEvent.change(screen.getByLabelText("Importe"), { target: { value: "1500" } });
    // El aviso nombra el adeudo y el exceso antes de dejar registrar.
    expect(await screen.findByText(/excede el adeudo/i)).toBeTruthy();
    const button = screen.getByRole("button", { name: /Registrar pago/ });
    fireEvent.click(button); // primer toque: arma la confirmación, NO registra
    expect(mocks.register).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: /Confirmar sobre-pago/ })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Confirmar sobre-pago/ }));
    await waitFor(() => expect(mocks.register).toHaveBeenCalledTimes(1));
    expect(mocks.register).toHaveBeenCalledWith(expect.objectContaining({ amountCents: 150000 }));
  });

  it("un pago DENTRO del adeudo registra al primer toque, sin confirmación extra", async () => {
    mocks.purchases = [purchase({ id: "pcard2", paymentMethod: "credit_card", totalConfirmed: 1000, lines: [{ lineId: "l1", ticketId: "t1", productId: "x", name: "Pieza", quantity: 1, unitCost: 1000 }], costAllocations: [{ lineId: "l1", merchandiseCents: 100000, supplierAdjustmentCents: 0, sourcingExpenseCents: 0, saleExpenseCents: 0, totalCents: 100000 }], status: "received" })];
    render(<ToastProvider><FinancialPositionCard /></ToastProvider>);
    fireEvent.click(screen.getByRole("button", { name: "Pago de tarjeta" }));
    fireEvent.change(screen.getByLabelText("Importe"), { target: { value: "600" } });
    fireEvent.click(screen.getByRole("button", { name: /Registrar pago/ }));
    await waitFor(() => expect(mocks.register).toHaveBeenCalledTimes(1));
    expect(mocks.register).toHaveBeenCalledWith(expect.objectContaining({ amountCents: 60000 }));
  });
});

describe("FinancialPositionCard (#632 r2 — fondos comprometidos y discrepancias)", () => {
  it("un reparto autorizado sin pagar resta de la sugerencia: $1,000 caja, $0 tarjeta, $700 comprometidos → $300", async () => {
    const { loadStoreProfitDistributions } = await import("../../app/firebase/firestoreData");
    vi.mocked(loadStoreProfitDistributions).mockReset().mockResolvedValue([
      { id: "d1", intentId: "i1", storeId: "s1", period: "2026-10", closeId: "c1", authorizedAmountCents: 70000,
        split: { ferCents: 35000, oliviaCents: 21000, investorCents: 14000 }, status: "authorized",
        authorizedByUid: "u_owner", authorizedAt: "", createdBy: "u_owner", createdAt: "" },
    ] as never);
    mocks.payments = [{ id: "pay1", orderId: "o1", storeId: "s1", date: "2026-11-10", method: "cash", kind: "payment", amount: 1000, amountCents: 100000, createdAt: "", createdBy: "u" }];
    render(<ToastProvider><FinancialPositionCard /></ToastProvider>);
    await waitFor(() => expect(screen.getByText(/para repartir se sugiere hasta/)).toBeTruthy());
    expect(screen.getByText(/\$300\.00/)).toBeTruthy();
    expect(screen.getByText(/comprometidos/)).toBeTruthy();
  });

  it("discrepancia negativa del estado visible: tickets $1,000 vs negocio confirmado $800 → diferencia de negocio −$200.00", async () => {
    const { loadCloseReconciliations } = await import("../../app/firebase/firestoreData");
    vi.mocked(loadCloseReconciliations).mockReset().mockResolvedValue([
      { id: "s1__2026-11", storeId: "s1", period: "2026-11", revision: 1, cardStatement: { businessCents: 80000 }, updatedBy: "u_owner", updatedAt: "" },
    ] as never);
    mocks.payments = [{ id: "pay1", orderId: "o1", storeId: "s1", date: "2026-11-10", method: "cash", kind: "payment", amount: 1000, amountCents: 100000, createdAt: "", createdBy: "u" }];
    mocks.purchases = [purchase({ date: "2026-11-03", totalConfirmed: 1000, paymentMethod: "credit_card" })];
    render(<ToastProvider><FinancialPositionCard /></ToastProvider>);
    // La fila llega con la conciliación cargada (async). La nota «supera el
    // negocio confirmado» se acredita en cardCycles.test.ts (misma derivación).
    expect(await screen.findByText(/diferencia de negocio [−-]\$200\.00/)).toBeTruthy();
  });
});
