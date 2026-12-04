// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "../../design-system";
import { ProfitDistributionScreen } from "./ProfitDistributionScreen";

// #459 — REPARTO DE UTILIDADES (real): sobre un periodo CERRADO (#458), con
// resumen disponible, autorización exclusiva de la dueña sobre el monto que
// ella decide (≤ máximo) y el motor canónico 50/30/20 de #128. La simulación
// pura vive en su propia pantalla (#459 Simulador).

const mocks = vi.hoisted(() => ({
  state: { orders: [], expenses: [], customers: [], purchases: [] as never[], pointOperations: [] as never[] },
  activeStore: { id: "s1", name: "Tienda", type: "inventory_tiered", ownerUid: "u_owner" },
  draftOwnerId: "u_owner",
  stateStatus: "ready" as "ready" | "loading" | "error",
  loadClosesForStore: vi.fn(),
  loadProfitDistributions: vi.fn(),
  authorizeProfitDistribution: vi.fn(),
  loadStoreProfitDistributions: vi.fn(async () => []),
  loadCloseReconciliations: vi.fn(async () => []),
  payments: [] as never[],
  purchases: [],
  expenses: [],
  pointOperations: [],
  financial: { status: "ready", activatedAt: "2026-01-01T00:00:00.000Z", cardPayments: [] as never[] } as { status: "idle" | "loading" | "ready" | "error"; activatedAt?: string; cardPayments: never[] },
  loadFinancialPosition: vi.fn(async () => {}),
}));
vi.mock("../../app/StoreProvider", () => ({ useStore: () => ({ ...mocks, stateStatus: mocks.stateStatus }) }));
vi.mock("../../app/firebase/firestoreData", () => ({
  loadClosesForStore: mocks.loadClosesForStore,
  loadProfitDistributions: mocks.loadProfitDistributions,
  authorizeProfitDistribution: mocks.authorizeProfitDistribution,
  loadStoreProfitDistributions: mocks.loadStoreProfitDistributions,
  loadCloseReconciliations: mocks.loadCloseReconciliations,
}));

const closeDoc = (period: string, resultCents: number, version = 1) => ({
  id: `s1__${period}__v${version}`, storeId: "s1", period, version,
  monthLabel: period, totals: { salesCents: 0, costCents: 0, expensesCents: 0, operatingResultCents: resultCents, collectionsCents: 0 },
  coverageComplete: true, fingerprint: "fp", state: "closed" as const,
  authorizedByUid: "u_owner", authorizedAt: "2026-12-01T00:00:00.000Z", createdBy: "u_owner", createdAt: "2026-12-01T00:00:00.000Z",
});

beforeEach(() => {
  cleanup();
  mocks.loadClosesForStore.mockReset().mockResolvedValue([closeDoc("2026-11", 300000)]);
  mocks.loadProfitDistributions.mockReset().mockResolvedValue([]);
  mocks.authorizeProfitDistribution.mockReset().mockResolvedValue({ id: "d1" });
});

describe("ProfitDistributionScreen (#459 reparto real)", () => {
  it("requiere un cierre oficial: sin snapshot cerrado lo explica y no ofrece autorizar", async () => {
    mocks.loadClosesForStore.mockResolvedValue([]);
    render(<ToastProvider><ProfitDistributionScreen /></ToastProvider>);
    await waitFor(() => expect(screen.getByText(/no hay periodos con cierre oficial/i)).toBeTruthy());
    expect(screen.queryByRole("button", { name: /Revisar y autorizar/i })).toBeNull();
  });

  it("periodo cerrado: resumen disponible con la versión y el máximo por resultados", async () => {
    render(<ToastProvider><ProfitDistributionScreen /></ToastProvider>);
    await waitFor(() => expect(screen.getByText(/Cerrado · v1/i)).toBeTruthy());
    expect(screen.getAllByText(/\$3,000\.00/).length).toBeGreaterThanOrEqual(1); // utilidad del snapshot (resumen y hint)
    expect(screen.getByText(/Máximo por resultados pendiente/i)).toBeTruthy();
    // Las lecturas válidas vacías confirman cero; no representan evidencia desconocida.
    expect(await screen.findByText(/Caja registrada/i)).toBeTruthy();
  });

  it("la dueña autoriza $400 sobre $3,000 → $200/$120/$80 y $2,600 remanente; con confirmación explícita", async () => {
    render(<ToastProvider><ProfitDistributionScreen /></ToastProvider>);
    await waitFor(() => expect(screen.getByRole("button", { name: /Revisar y autorizar/i })).toBeTruthy());
    fireEvent.change(screen.getByLabelText(/Importe a autorizar/i), { target: { value: "400" } });
    expect(screen.getByText("$200.00")).toBeTruthy();
    expect(screen.getByText("$120.00")).toBeTruthy();
    expect(screen.getByText("$80.00")).toBeTruthy();
    expect(screen.getByText(/\$2,600\.00/)).toBeTruthy(); // remanente sin autorizar
    // #459 r5: autorizar dinero exige confirmación — el botón solo abre la
    // revisión; NADA se escribe sin el «Autorizar» explícito.
    fireEvent.click(screen.getByRole("button", { name: /Revisar y autorizar/i }));
    expect(mocks.authorizeProfitDistribution).not.toHaveBeenCalled();
    expect(screen.getByText(/Autorizar reparto/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Autorizar" }));
    await waitFor(() => expect(mocks.authorizeProfitDistribution).toHaveBeenCalledTimes(1));
    const doc = mocks.authorizeProfitDistribution.mock.calls[0][0];
    expect(doc.authorizedAmountCents).toBe(40000);
    expect(doc.split).toEqual({ ferCents: 20000, oliviaCents: 12000, investorCents: 8000 });
    expect(doc.period).toBe("2026-11");
  });

  it("#459 r5: cancelar la revisión NO autoriza nada", async () => {
    render(<ToastProvider><ProfitDistributionScreen /></ToastProvider>);
    await waitFor(() => expect(screen.getByRole("button", { name: /Revisar y autorizar/i })).toBeTruthy());
    fireEvent.change(screen.getByLabelText(/Importe a autorizar/i), { target: { value: "100" } });
    fireEvent.click(screen.getByRole("button", { name: /Revisar y autorizar/i }));
    fireEvent.click(screen.getByRole("button", { name: "Cancelar" }));
    expect(mocks.authorizeProfitDistribution).not.toHaveBeenCalled();
  });

  it("ya autorizado descuenta del máximo: $3,000 − $400 previos → máximo $2,600 visible", async () => {
    mocks.loadProfitDistributions.mockResolvedValue([{
      id: "d0", storeId: "s1", period: "2026-11", closeId: "s1__2026-11__v1",
      authorizedAmountCents: 40000, split: { ferCents: 20000, oliviaCents: 12000, investorCents: 8000 },
      status: "authorized", authorizedByUid: "u_owner", authorizedAt: "2026-12-02T00:00:00.000Z",
      createdBy: "u_owner", createdAt: "2026-12-02T00:00:00.000Z",
    }]);
    render(<ToastProvider><ProfitDistributionScreen /></ToastProvider>);
    await waitFor(() => expect(screen.getByText(/Utilidad ya autorizada/i)).toBeTruthy());
    expect(screen.getAllByText(/\$2,600\.00/).length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText(/Historial del periodo/i)).toBeTruthy();
  });

  it("pérdida previa compensa la base antes del máximo (motor #128)", async () => {
    mocks.loadClosesForStore.mockResolvedValue([
      closeDoc("2026-10", -100000),
      closeDoc("2026-11", 300000),
    ]);
    render(<ToastProvider><ProfitDistributionScreen /></ToastProvider>);
    await waitFor(() => expect(screen.getByText(/Pérdidas previas compensadas/i)).toBeTruthy());
    expect(screen.getByText(/−\$1,000\.00/)).toBeTruthy();
    expect(screen.getAllByText(/\$2,000\.00/).length).toBeGreaterThanOrEqual(1); // base/máximo
  });

  it("no es la dueña: consulta sin CTA de autorización", async () => {
    mocks.draftOwnerId = "u_other";
    render(<ToastProvider><ProfitDistributionScreen /></ToastProvider>);
    await waitFor(() => expect(screen.getByText(/Solo la dueña/i)).toBeTruthy());
    expect(screen.queryByRole("button", { name: /Revisar y autorizar/i })).toBeNull();
    mocks.draftOwnerId = "u_owner";
  });

  it("versiones coexisten (v1/v2): la pérdida del periodo cuenta UNA vez y manda v2 (#202)", async () => {
    mocks.loadClosesForStore.mockReset().mockResolvedValue([
      closeDoc("2026-10", -100000, 1),
      closeDoc("2026-10", -100000, 2), // reapertura: misma pérdida, versión nueva
      closeDoc("2026-11", 300000),
    ]);
    render(<ToastProvider><ProfitDistributionScreen /></ToastProvider>);
    await waitFor(() => expect(screen.getByText(/Pérdidas previas compensadas/i)).toBeTruthy());
    expect(screen.getAllByText(/−\$1,000\.00/).length).toBeGreaterThanOrEqual(1); // UNA vez, no dos
    expect(screen.getByText(/Cerrado · v1/i)).toBeTruthy(); // noviembre v1 (único)
  });
});


describe("#459 r6 — ciclo de vida del intento en la UI", () => {
  it("cada revisión acuña un intentId nuevo; el reintento de la MISMA revisión lo conserva", async () => {
    render(<ToastProvider><ProfitDistributionScreen /></ToastProvider>);
    await waitFor(() => expect(screen.getByRole("button", { name: /Revisar y autorizar/i })).toBeTruthy());
    fireEvent.change(screen.getByLabelText(/Importe a autorizar/i), { target: { value: "400" } });
    fireEvent.click(screen.getByRole("button", { name: /Revisar y autorizar/i }));
    fireEvent.click(screen.getByRole("button", { name: "Autorizar" }));
    await waitFor(() => expect(mocks.authorizeProfitDistribution).toHaveBeenCalledTimes(1));
    const first = mocks.authorizeProfitDistribution.mock.calls[0][0].intentId;
    expect(first).toBeTruthy();
    // Una NUEVA revisión (tras éxito el importe se limpia): nuevo intento —
    // nunca absorbe un importe distinto con la identidad del anterior.
    fireEvent.change(screen.getByLabelText(/Importe a autorizar/i), { target: { value: "600" } });
    fireEvent.click(screen.getByRole("button", { name: /Revisar y autorizar/i }));
    fireEvent.click(screen.getByRole("button", { name: "Autorizar" }));
    await waitFor(() => expect(mocks.authorizeProfitDistribution).toHaveBeenCalledTimes(2));
    expect(mocks.authorizeProfitDistribution.mock.calls[1][0].intentId).not.toBe(first);
    expect(mocks.authorizeProfitDistribution.mock.calls[1][0].authorizedAmountCents).toBe(60000);
  });
});

describe("#219 — contratos de captura del Reparto (auditoría Cierre/Reparto)", () => {
  it("rechaza un importe a autorizar con fracción menor al centavo — nunca redondeo silencioso en dinero real", async () => {
    render(<ToastProvider><ProfitDistributionScreen /></ToastProvider>);
    await waitFor(() => expect(screen.getByText(/Cerrado · v1/i)).toBeTruthy());
    const field = screen.getByLabelText(/Importe a autorizar/i);
    fireEvent.change(field, { target: { value: "100.001" } });
    expect(await screen.findByText(/pesos con centavos \(máximo dos decimales\)/i)).toBeTruthy();
    expect(screen.getByRole("button", { name: /Revisar y autorizar reparto/i })).toBeDisabled();
    expect(mocks.authorizeProfitDistribution).not.toHaveBeenCalled();
  });

  it("un importe grande válido de dos decimales se autoriza sin fricción (regresión de magnitud)", async () => {
    mocks.loadClosesForStore.mockResolvedValue([closeDoc("2026-11", 30000000)]); // $300,000 disponibles
    render(<ToastProvider><ProfitDistributionScreen /></ToastProvider>);
    await waitFor(() => expect(screen.getByText(/Cerrado · v1/i)).toBeTruthy());
    fireEvent.change(screen.getByLabelText(/Importe a autorizar/i), { target: { value: "131072.02" } });
    expect(screen.queryByText(/máximo dos decimales/i)).toBeNull();
    expect(screen.getByRole("button", { name: /Revisar y autorizar reparto/i })).toBeEnabled();
  });
});

describe("#632 r2 — liquidez y obligaciones visibles en el reparto", () => {
  beforeEach(() => {
    cleanup();
    mocks.loadClosesForStore.mockReset().mockResolvedValue([closeDoc("2026-11", 300000)]);
    mocks.loadProfitDistributions.mockReset().mockResolvedValue([]);
    mocks.authorizeProfitDistribution.mockReset().mockResolvedValue({ id: "d1" });
    mocks.loadStoreProfitDistributions.mockReset().mockResolvedValue([]);
    mocks.loadCloseReconciliations.mockReset().mockResolvedValue([]);
    mocks.state.purchases = [];
    mocks.state.pointOperations = [];
    mocks.financial = { status: "ready", activatedAt: "2026-01-01T00:00:00.000Z", cardPayments: [] };
    mocks.payments = [];
  });

  it("muestra caja, obligación de tarjeta y repartos comprometidos con el mismo límite que Inicio", async () => {
    mocks.financial = { status: "ready", activatedAt: "2026-11-01T00:00:00.000Z", cardPayments: [] };
    mocks.payments = [{ id: "pay1", orderId: "o1", storeId: "s1", date: "2026-11-10", method: "cash", kind: "payment", amount: 1000, amountCents: 100000, createdAt: "", createdBy: "u" }] as never;
    mocks.state.purchases = [{ id: "p1", storeId: "s1", date: "2026-11-03", lines: [], subtotal: 0, totalConfirmed: 500, paymentMethod: "credit_card", createdAt: "", updatedAt: "" } as never];
    mocks.loadCloseReconciliations.mockResolvedValue([
      { id: "s1__2026-11", storeId: "s1", period: "2026-11", revision: 1, cardStatement: { businessCents: 80000 }, updatedBy: "u_owner", updatedAt: "" },
    ] as never);
    mocks.loadStoreProfitDistributions.mockResolvedValue([
      { id: "d1", intentId: "i1", storeId: "s1", period: "2026-10", closeId: "c1", authorizedAmountCents: 70000,
        split: { ferCents: 35000, oliviaCents: 21000, investorCents: 14000 }, status: "authorized",
        authorizedByUid: "u_owner", authorizedAt: "", createdBy: "u_owner", createdAt: "" },
    ] as never);
    render(<ToastProvider><ProfitDistributionScreen /></ToastProvider>);
    expect(await screen.findByText(/Caja registrada/)).toBeTruthy();
    expect(screen.getAllByText(/Obligación de tarjeta pendiente/).length).toBeGreaterThanOrEqual(1); // fila + restricción
    expect(screen.getAllByText(/comprometidos/).length).toBeGreaterThanOrEqual(1);
    // $1,000 caja − $800 tarjeta − $700 comprometidos → $0 sugerido.
    expect(screen.getAllByText(/\$0\.00/).length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText(/Para repartir se sugiere hasta/)).toBeTruthy();
  });

  it("muestra en Reparto el ciclo estimado y la fecha límite confirmada", async () => {
    mocks.loadCloseReconciliations.mockResolvedValueOnce([
      { id: "s1__2026-11", storeId: "s1", period: "2026-11", revision: 1,
        cardStatement: { businessCents: 80000, dueDate: "2026-12-15" }, updatedBy: "u_owner", updatedAt: "" },
    ] as never);
    render(<ToastProvider><ProfitDistributionScreen /></ToastProvider>);
    expect(await screen.findByText(/Corte nominal 2026-11 \(estimada\) · Fecha límite 2026-12-15/)).toBeTruthy();
  });

  it("reserva una confirmación agregada histórica sin tickets antes de mostrar el máximo de reparto", async () => {
    mocks.financial = { status: "ready", activatedAt: "2026-11-01T00:00:00.000Z", cardPayments: [] };
    mocks.payments = [{ id: "pay1", orderId: "o1", storeId: "s1", date: "2026-11-10", method: "cash", kind: "payment", amount: 1000, amountCents: 100000, createdAt: "", createdBy: "u" }] as never;
    mocks.loadCloseReconciliations.mockResolvedValue([
      { id: "s1__2026-10", storeId: "s1", period: "2026-10", revision: 1, cardStatement: { businessCents: 70000 }, updatedBy: "u_owner", updatedAt: "" },
    ] as never);

    render(<ToastProvider><ProfitDistributionScreen /></ToastProvider>);

    expect((await screen.findAllByText(/Obligación de tarjeta pendiente/)).length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText("$700.00")).toBeTruthy();
    expect(screen.getByText(/Para repartir se sugiere hasta/)).toBeTruthy();
    expect(screen.getByText("$300.00")).toBeTruthy();
  });

  it("la revisión nombra el exceso sobre el efectivo libre sugerido antes de autorizar", async () => {
    mocks.financial = { status: "ready", activatedAt: "2026-11-01T00:00:00.000Z", cardPayments: [] };
    mocks.payments = [{ id: "pay1", orderId: "o1", storeId: "s1", date: "2026-11-10", method: "cash", kind: "payment", amount: 1000, amountCents: 100000, createdAt: "", createdBy: "u" }] as never;
    mocks.state.purchases = [{ id: "p1", storeId: "s1", date: "2026-11-03", lines: [], subtotal: 0, totalConfirmed: 500, paymentMethod: "credit_card", createdAt: "", updatedAt: "" } as never];
    mocks.loadCloseReconciliations.mockResolvedValue([
      { id: "s1__2026-11", storeId: "s1", period: "2026-11", revision: 1, cardStatement: { businessCents: 80000 }, updatedBy: "u_owner", updatedAt: "" },
    ] as never);
    render(<ToastProvider><ProfitDistributionScreen /></ToastProvider>);
    await screen.findByText(/¿Cuánto desea autorizar\?/);
    fireEvent.change(screen.getByLabelText(/Importe a autorizar/i), { target: { value: "800" } });
    fireEvent.click(screen.getByRole("button", { name: /Revisar y autorizar reparto/ }));
    // Caja $1,000 − obligación de tarjeta $800 = $200 libres; autorizar $800
    // excede por $600 y la revisión lo nombra antes de Autorizar.
    await waitFor(() =>
      expect(screen.getAllByText((_, element) =>
        element?.tagName === "P" && !!element.textContent?.includes("Supera el efectivo libre sugerido por") && !!element.textContent?.includes("$600.00")).length
      ).toBeGreaterThan(0));
    expect(screen.getByRole("button", { name: "Autorizar" })).toBeTruthy();
  });

  it("no presenta caja libre cuando falla la lectura de obligaciones o repartos comprometidos", async () => {
    mocks.financial = { status: "ready", activatedAt: "2026-11-01T00:00:00.000Z", cardPayments: [] };
    mocks.payments = [{ id: "pay1", orderId: "o1", storeId: "s1", date: "2026-11-10", method: "cash", kind: "payment", amount: 1000, amountCents: 100000, createdAt: "", createdBy: "u" }] as never;
    mocks.state.purchases = [{ id: "p1", storeId: "s1", date: "2026-11-03", lines: [], subtotal: 0, totalConfirmed: 700, paymentMethod: "credit_card", createdAt: "", updatedAt: "" } as never];
    mocks.loadCloseReconciliations.mockRejectedValueOnce(new Error("offline"));
    mocks.loadStoreProfitDistributions.mockRejectedValueOnce(new Error("offline"));

    render(<ToastProvider><ProfitDistributionScreen /></ToastProvider>);

    expect(await screen.findByRole("alert")).toHaveTextContent(/no se pudo verificar la disponibilidad/i);
    expect(screen.queryByText(/para repartir se sugiere hasta/i)).toBeNull();
  });

  it("no permite autorizar otro reparto si no se pudo leer el historial ya autorizado", async () => {
    mocks.loadProfitDistributions.mockRejectedValueOnce(new Error("offline"));

    render(<ToastProvider><ProfitDistributionScreen /></ToastProvider>);

    expect(await screen.findByRole("alert")).toHaveTextContent(/no se pudo cargar el historial de repartos/i);
    expect(screen.getByRole("button", { name: /Revisar y autorizar/i })).toBeDisabled();
  });

  it("bloquea abrir el reparto si falla solo una lectura financiera indispensable", async () => {
    mocks.loadCloseReconciliations.mockRejectedValueOnce(new Error("offline"));

    render(<ToastProvider><ProfitDistributionScreen /></ToastProvider>);

    expect(await screen.findByRole("alert")).toHaveTextContent(/no se pudo verificar la disponibilidad/i);
    fireEvent.change(screen.getByLabelText(/Importe a autorizar/i), { target: { value: "100" } });
    expect(screen.getByRole("button", { name: /Revisar y autorizar/i })).toBeDisabled();
    expect(mocks.authorizeProfitDistribution).not.toHaveBeenCalled();
  });

  it("vuelve a leer compromisos y conciliaciones al confirmar; si falla no escribe el reparto", async () => {
    mocks.loadStoreProfitDistributions.mockResolvedValueOnce([]).mockRejectedValueOnce(new Error("offline"));
    mocks.loadCloseReconciliations.mockResolvedValueOnce([]).mockRejectedValueOnce(new Error("offline"));

    render(<ToastProvider><ProfitDistributionScreen /></ToastProvider>);
    fireEvent.change(screen.getByLabelText(/Importe a autorizar/i), { target: { value: "100" } });
    await waitFor(() => expect(screen.getByRole("button", { name: /Revisar y autorizar/i })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: /Revisar y autorizar/i }));
    fireEvent.click(screen.getByRole("button", { name: "Autorizar" }));

    expect(await screen.findByText(/no se pudo verificar la disponibilidad\. No se autorizó el reparto/i)).toBeTruthy();
    expect(mocks.loadStoreProfitDistributions).toHaveBeenCalledTimes(2);
    expect(mocks.loadCloseReconciliations).toHaveBeenCalledTimes(2);
    expect(mocks.authorizeProfitDistribution).not.toHaveBeenCalled();
  });
});
