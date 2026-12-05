// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "../../design-system";
import { OrderPaymentsSheet } from "./OrderPaymentsSheet";
import type { Order, OrderPayment } from "../../types";

const store = vi.hoisted(() => ({
  payments: [] as OrderPayment[],
  loadOrderPayments: vi.fn(),
  registerOrderPayment: vi.fn(),
  materializeInheritedDeposit: vi.fn(),
  state: { stores: [{ id: "s1", ownerUid: "owner-1" }], orders: [] as Order[] },
  authUser: { uid: "owner-1", role: "member" } as { uid: string; role: string } | null,
}));
vi.mock("../../app/StoreProvider", () => ({ useStore: () => store }));

afterEach(() => {
  store.state.orders = [];
});

const order: Order = {
  id: "o1",
  storeId: "s1",
  customerId: "c1",
  items: [{ lineId: "l1", productName: "Caja adviento", quantity: 1, unitPrice: 1500, subtotal: 1500 }],
  deposit: 0,
  orderStatus: "confirmed",
  paymentStatus: "unpaid",
  createdAt: "2026-11-01T00:00:00.000Z",
  updatedAt: "2026-11-01T00:00:00.000Z",
};

const transfer = (amount: number, date: string, id: string): OrderPayment => ({
  id,
  orderId: "o1",
  storeId: "s1",
  date,
  method: "transfer",
  kind: "payment",
  amount,
  createdAt: `${date}T12:00:00.000Z`,
  createdBy: "u1",
});

function renderSheet(o: Order = order) {
  return render(
    <ToastProvider>
      <OrderPaymentsSheet order={o} open onClose={() => {}} />
    </ToastProvider>
  );
}

describe("OrderPaymentsSheet", () => {
  beforeEach(() => {
    store.payments = [];
    store.state.orders = [];
    store.loadOrderPayments.mockReset().mockResolvedValue(undefined);
    store.registerOrderPayment.mockReset().mockResolvedValue(undefined);
    store.materializeInheritedDeposit.mockReset().mockResolvedValue(undefined);
  });

  it("lists the payments with method and amount, and shows received/balance (issue case)", async () => {
    store.payments = [
      transfer(1010, "2026-10-31", "p1"),
      { id: "p2", orderId: "o1", storeId: "s1", date: "2026-11-01", method: "cash", kind: "payment", amount: 200, createdAt: "2026-11-01T12:00:00.000Z", createdBy: "u1" },
    ];
    renderSheet();
    expect(await screen.findByText("Transferencia")).toBeInTheDocument();
    expect(screen.getByText("Efectivo")).toBeInTheDocument();
    expect(screen.getByText("$1,010.00")).toBeInTheDocument();
    expect(screen.getByText("$200.00")).toBeInTheDocument();
    expect(screen.getByText("Recibido")).toBeInTheDocument();
    expect(screen.getByText("$1,210.00")).toBeInTheDocument();
    expect(screen.getByText("$290.00")).toBeInTheDocument(); // saldo contra $1,500
    expect(store.loadOrderPayments).toHaveBeenCalledWith("o1");
  });

  it("registers a cobro with amount, method and date through the store action", async () => {
    renderSheet();
    await waitFor(() => expect(screen.getByRole("button", { name: "Registrar cobro" })).toBeEnabled());
    fireEvent.change(screen.getByLabelText("Monto"), { target: { value: "150" } });
    fireEvent.change(screen.getByLabelText("Fecha de recepción"), { target: { value: "2026-11-02" } });
    fireEvent.click(screen.getByRole("button", { name: "Registrar cobro" }));
    await waitFor(() => expect(store.registerOrderPayment).toHaveBeenCalledTimes(1));
    expect(store.registerOrderPayment).toHaveBeenCalledWith(
      order,
      expect.objectContaining({ kind: "payment", method: "cash", amountText: "150", date: "2026-11-02" })
    );
  });

  it("sanitizes the Monto field to two decimals while typing (#168 F6)", async () => {
    renderSheet();
    await waitFor(() => expect(screen.getByRole("button", { name: "Registrar ajuste o devolución" })).toBeEnabled());
    const monto = screen.getByLabelText("Monto") as HTMLInputElement;
    fireEvent.change(monto, { target: { value: "150.555" } });
    expect(monto.value).toBe("150.55"); // what you see is what registers — no cent drift
    const ajuste = () => screen.getByLabelText("Monto del ajuste");
    fireEvent.click(screen.getByRole("button", { name: "Registrar ajuste o devolución" }));
    fireEvent.change(ajuste(), { target: { value: "-99.999" } });
    expect((ajuste() as HTMLInputElement).value).toBe("99.99"); // direction owns the sign
  });

  it("reuses the same record id on retry so a resend never duplicates", async () => {
    store.registerOrderPayment.mockRejectedValue(new Error(""));
    renderSheet();
    await waitFor(() => expect(screen.getByRole("button", { name: "Registrar cobro" })).toBeEnabled());
    fireEvent.change(screen.getByLabelText("Monto"), { target: { value: "150" } });
    fireEvent.click(screen.getByRole("button", { name: "Registrar cobro" }));
    await waitFor(() => expect(screen.getByText(/No se pudo completar la operación/i)).toBeInTheDocument());
    store.registerOrderPayment.mockResolvedValue(undefined);
    fireEvent.click(screen.getByRole("button", { name: "Registrar cobro" }));
    await waitFor(() => expect(store.registerOrderPayment).toHaveBeenCalledTimes(2));
    const first = store.registerOrderPayment.mock.calls[0][1] as { id: string };
    const second = store.registerOrderPayment.mock.calls[1][1] as { id: string };
    expect(first.id).toBe(second.id);
  });

  it("demands the anticipo's date/method on the first payment of a pending inherited deposit (PO 2026-11-03)", async () => {
    const inheritedOrder: Order = { ...order, deposit: 400 };
    render(
      <ToastProvider>
        <OrderPaymentsSheet order={inheritedOrder} open onClose={() => {}} />
      </ToastProvider>
    );
    expect(screen.getByText(/Anticipo previo/i)).toBeInTheDocument();
    expect(screen.getByLabelText(/Método del anticipo/i)).toBeInTheDocument();
    expect(screen.getByLabelText(/Fecha del anticipo/i)).toBeInTheDocument();
    // The pending deposit already counts as received: saldo 1,500 − 400.
    expect(screen.getByText("$1,100.00")).toBeInTheDocument();

    // Without the anticipo date the first payment is rejected — nothing saved.
    // (#177 gates the button behind the initial load; wait for it to enable.)
    await waitFor(() => expect(screen.getByRole("button", { name: "Registrar cobro" })).not.toBeDisabled());
    fireEvent.change(screen.getByLabelText("Monto"), { target: { value: "100" } });
    fireEvent.click(screen.getByRole("button", { name: "Registrar cobro" }));
    expect(await screen.findByText(/Selecciona el método del anticipo previo/i)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(/Método del anticipo/i), { target: { value: "cash" } });
    fireEvent.click(screen.getByRole("button", { name: "Registrar cobro" }));
    expect(await screen.findByText(/estímala si no la recuerdas/i)).toBeInTheDocument();
    expect(store.registerOrderPayment).not.toHaveBeenCalled();

    // Supplying the estimated date lets the payment through, carrying it.
    fireEvent.change(screen.getByLabelText(/Fecha del anticipo/i), { target: { value: "2026-10-20" } });
    fireEvent.change(screen.getByLabelText(/Método del anticipo/i), { target: { value: "cash" } });
    fireEvent.click(screen.getByRole("button", { name: "Registrar cobro" }));
    await waitFor(() => expect(store.registerOrderPayment).toHaveBeenCalledTimes(1));
    expect(store.registerOrderPayment).toHaveBeenCalledWith(
      inheritedOrder,
      expect.objectContaining({ kind: "payment", inherited: { method: "cash", date: "2026-10-20" } })
    );
  });
});

describe("OrderPaymentsSheet installment calendar (#165)", () => {
  const planOrder: Order = {
    ...order,
    items: [{ lineId: "l1", productName: "Caja adviento", quantity: 1, unitPrice: 1800, subtotal: 1800 }],
    // Relative due date (+14d): a FIXED date made this suite a time bomb —
    // the day after it, cuota 1 turned «Atrasada» and «Parcial» vanished
    // (broke on 2026-11-15/16 depending on TZ). Future-relative keeps the
    // calendar deterministic: the first cuota is always upcoming.
    installments: {
      count: 6,
      frequency: "monthly",
      firstDueDate: new Date(Date.now() + 14 * 86_400_000).toISOString().slice(0, 10),
      agreedAt: "2026-11-01",
      agreedBy: "u1",
    },
  };

  beforeEach(() => {
    store.payments = [];
    store.loadOrderPayments.mockReset().mockResolvedValue(undefined);
    store.registerOrderPayment.mockReset().mockResolvedValue(undefined);
    store.materializeInheritedDeposit.mockReset().mockResolvedValue(undefined);
  });

  function renderPlanSheet(orderOverride: Order = planOrder) {
    return render(
      <ToastProvider>
        <OrderPaymentsSheet order={orderOverride} open onClose={() => {}} />
      </ToastProvider>
    );
  }

  it("shows the expected calendar separately from received and balance", async () => {
    store.payments = [transfer(100, "2026-11-02", "p1")];
    // #168: the calendar reads the order doc accumulator (the same Σ the
    // records below carry — the sheet lists them as evidence).
    renderPlanSheet({ ...planOrder, paymentsReceivedCents: 10000 });
    expect(await screen.findByText("Calendario previsto")).toBeInTheDocument();
    expect(screen.getByText(/Cuota 1 ·/)).toBeInTheDocument();
    expect(screen.getByText(/Cuota 6 ·/)).toBeInTheDocument();
    expect(screen.getAllByText("$300.00").length).toBeGreaterThanOrEqual(6);
    // $100 cubre parcialmente la cuota más próxima; 2 recibos ≠ 2 cuotas.
    expect(screen.getByText("Parcial")).toBeInTheDocument();
    expect(screen.getByText("0 de 6 cubiertas")).toBeInTheDocument();
    // Recibido y saldo siguen siendo los mismos cobros de #123.
    expect(screen.getByText("Recibido")).toBeInTheDocument();
    expect(screen.getAllByText("$100.00").length).toBeGreaterThanOrEqual(2); // recibido y registro
    expect(screen.getByText("$1,700.00")).toBeInTheDocument();
  });

  it("tells the operator the pieces are NOT reserved until the first abono, and delivery waits", async () => {
    renderPlanSheet();
    expect(await screen.findByText(/se aparta con el primer abono/i)).toBeInTheDocument();
    expect(screen.getByText(/entrega se habilita al liquidar/i)).toBeInTheDocument();
  });

  it("marks the reservation and covered cuotas as money arrives (illustrative case)", async () => {
    store.payments = [1, 2, 3, 4, 5].map((n) => transfer(300, `2026-11-${String(n).padStart(2, "0")}`, `p${n}`));
    renderPlanSheet({ ...planOrder, installmentsReservedAt: "2026-11-02T10:00:00.000Z", paymentsReceivedCents: 150000 });
    expect(await screen.findByText(/apartadas desde el primer abono/i)).toBeInTheDocument();
    expect(screen.getByText("5 de 6 cubiertas")).toBeInTheDocument();
    expect(screen.getByText("$1,500.00")).toBeInTheDocument();
    expect(screen.getAllByText("$300.00").length).toBeGreaterThanOrEqual(2); // cuotas y saldo
    expect(screen.getByText("Pendiente")).toBeInTheDocument();
  });

  it("flags late cuotas informationally — no penalties exist", async () => {
    renderPlanSheet({
      ...planOrder,
      installments: { count: 6, frequency: "monthly", firstDueDate: "2026-08-15", agreedAt: "2026-08-01", agreedBy: "u1" },
    });
    expect(screen.getAllByText("Atrasada").length).toBeGreaterThanOrEqual(1);
    await waitFor(() => expect(screen.getByRole("button", { name: "Registrar cobro" })).toBeEnabled());
  });

  it("keeps the plain payments sheet for ordinary orders", async () => {
    renderPlanSheet({ ...order });
    expect(await screen.findByText(/Sin cobros registrados/i)).toBeInTheDocument();
    expect(screen.queryByText("Calendario previsto")).toBeNull();
  });
});

describe("payment history loading and recovery", () => {
  beforeEach(() => {
    store.payments = [];
    store.loadOrderPayments.mockReset().mockResolvedValue(undefined);
    store.registerOrderPayment.mockReset().mockResolvedValue(undefined);
    store.materializeInheritedDeposit.mockReset().mockResolvedValue(undefined);
  });
  it("keeps canonical money visible and blocks registration until the history loads", async () => {
    let finish!: () => void;
    store.payments = [];
    store.loadOrderPayments.mockReturnValueOnce(new Promise<void>((resolve) => { finish = resolve; }));
    const canonical = { ...order, paymentsReceivedCents: 40000, paymentsRevision: 1 };
    render(<ToastProvider><OrderPaymentsSheet order={canonical} open onClose={() => {}} /></ToastProvider>);
    expect(screen.getByRole("status")).toHaveTextContent("Cargando cobros");
    expect(screen.getByText("$400.00")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Registrar cobro" })).toBeDisabled();
    expect(screen.queryByText("Sin cobros registrados.")).toBeNull();
    await act(async () => finish());
    await waitFor(() => expect(screen.getByRole("button", { name: "Registrar cobro" })).toBeEnabled());
  });

  it("preserves typed input after a load error and explicitly reloads before allowing a payment", async () => {
    store.payments = [];
    store.loadOrderPayments.mockRejectedValueOnce(new Error("Sin conexión"));
    renderSheet();
    fireEvent.change(screen.getByLabelText("Monto"), { target: { value: "150" } });
    await screen.findByText(/No se pudo cargar el detalle/);
    expect(screen.getByRole("button", { name: "Registrar cobro" })).toBeDisabled();
    expect(screen.getByLabelText("Monto")).toHaveValue("150");
    store.loadOrderPayments.mockResolvedValueOnce(undefined);
    fireEvent.click(screen.getByRole("button", { name: "Volver a cargar cobros" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Registrar cobro" })).toBeEnabled());
    expect(screen.getByLabelText("Monto")).toHaveValue("150");
    expect(store.registerOrderPayment).not.toHaveBeenCalled();
  });
});

it("does not announce a late success after the payment sheet has been closed", async () => {
  store.payments = [];
  store.loadOrderPayments.mockReset().mockResolvedValue(undefined);
  let finish!: () => void;
  store.registerOrderPayment.mockReset().mockReturnValue(new Promise<void>((resolve) => { finish = resolve; }));
  const view = renderSheet();
  await waitFor(() => expect(screen.getByRole("button", { name: "Registrar cobro" })).toBeEnabled());
  fireEvent.change(screen.getByLabelText("Monto"), { target: { value: "150" } });
  fireEvent.click(screen.getByRole("button", { name: "Registrar cobro" }));
  view.rerender(<ToastProvider><OrderPaymentsSheet order={order} open={false} onClose={() => {}} /></ToastProvider>);
  await act(async () => finish());
  expect(screen.queryByText("Cobro registrado")).toBeNull();
});


describe("mobile adjustment direction (#218)", () => {
  beforeEach(() => {
    store.payments = [];
    store.loadOrderPayments.mockReset().mockResolvedValue(undefined);
    store.registerOrderPayment.mockReset().mockResolvedValue(undefined);
    store.materializeInheritedDeposit.mockReset().mockResolvedValue(undefined);
  });
  it.each(["subtract", "add"] as const)("submits %s without typing a sign", async (direction) => {
    // $200 received: the $150 subtract stays inside the #270 cap.
    const withAccumulator = { ...order, paymentsReceivedCents: 20000 };
    renderSheet(withAccumulator);
    await waitFor(() => expect(screen.getByRole("button", { name: "Registrar ajuste o devolución" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Registrar ajuste o devolución" }));
    expect(screen.getByLabelText("Dirección")).toHaveValue("subtract");
    fireEvent.change(screen.getByLabelText("Dirección"), { target: { value: direction } });
    const amount = screen.getByLabelText("Monto del ajuste");
    expect(amount).toHaveAttribute("inputMode", "decimal");
    fireEvent.change(amount, { target: { value: "150" } });
    fireEvent.change(screen.getByLabelText("Motivo (obligatorio)"), { target: { value: "Corrección" } });
    if (direction === "subtract") {
      fireEvent.change(screen.getByLabelText("Método de devolución"), { target: { value: "transfer" } });
      fireEvent.change(screen.getByLabelText("Fecha de devolución"), { target: { value: "2026-11-02" } });
    }
    fireEvent.click(screen.getByRole("button", { name: "Guardar ajuste" }));
    if (direction === "subtract") {
      // #474: money leaving needs the explicit second tap.
      const confirm = await screen.findByRole("button", { name: /Confirmar devolución de \$150\.00/ });
      fireEvent.click(confirm);
    }
    await waitFor(() => expect(store.registerOrderPayment).toHaveBeenCalledWith(withAccumulator, expect.objectContaining({
      kind: "adjustment", direction, amountText: "150", note: "Corrección",
      ...(direction === "subtract" ? { method: "transfer", date: "2026-11-02" } : {}),
    })));
  });
});

describe("#270 subtract cap: Restar is limited to what this order received", () => {
  beforeEach(() => {
    store.payments = [];
    store.loadOrderPayments.mockReset().mockResolvedValue(undefined);
    store.registerOrderPayment.mockReset().mockResolvedValue(undefined);
    store.materializeInheritedDeposit.mockReset().mockResolvedValue(undefined);
  });

  async function openAdjust(o: Order) {
    renderSheet(o);
    await waitFor(() => expect(screen.getByRole("button", { name: "Registrar ajuste o devolución" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Registrar ajuste o devolución" }));
  }

  it("shows the max subtractable when Restar is chosen, not for Sumar", async () => {
    await openAdjust({ ...order, paymentsReceivedCents: 10000 });
    expect(await screen.findByText(/Puedes restar hasta \$100\.00 — lo cobrado en este pedido/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Dirección"), { target: { value: "add" } });
    expect(screen.queryByText(/lo cobrado en este pedido/)).toBeNull();
  });

  it("an order without an accumulator caps at $0.00", async () => {
    await openAdjust(order);
    expect(await screen.findByText(/Puedes restar hasta \$0\.00 — lo cobrado en este pedido/)).toBeInTheDocument();
  });

  it("blocks a subtract beyond the cap without losing the capture (#270 repro)", async () => {
    await openAdjust({ ...order, paymentsReceivedCents: 10000 });
    fireEvent.change(screen.getByLabelText("Monto del ajuste"), { target: { value: "600" } });
    fireEvent.change(screen.getByLabelText("Motivo (obligatorio)"), { target: { value: "Devolución con typo" } });
    fireEvent.click(screen.getByRole("button", { name: "Guardar ajuste" }));
    expect(await screen.findByText(/El ajuste excede lo recibido en este pedido\. Puedes restar hasta \$100\.00/)).toBeInTheDocument();
    expect(store.registerOrderPayment).not.toHaveBeenCalled();
    expect(screen.getByLabelText("Monto del ajuste")).toHaveValue("600");
    expect(screen.getByLabelText("Motivo (obligatorio)")).toHaveValue("Devolución con typo");
  });

  it("submits a subtract within the cap", async () => {
    await openAdjust({ ...order, paymentsReceivedCents: 10000 });
    fireEvent.change(screen.getByLabelText("Monto del ajuste"), { target: { value: "100" } });
    fireEvent.change(screen.getByLabelText("Motivo (obligatorio)"), { target: { value: "Devolución" } });
    fireEvent.change(screen.getByLabelText("Método de devolución"), { target: { value: "cash" } });
    fireEvent.change(screen.getByLabelText("Fecha de devolución"), { target: { value: "2026-11-02" } });
    fireEvent.click(screen.getByRole("button", { name: "Guardar ajuste" }));
    // #474: the first tap only arms; the second confirms the exact amount.
    fireEvent.click(await screen.findByRole("button", { name: /Confirmar devolución de \$100\.00/ }));
    await waitFor(() =>
      expect(store.registerOrderPayment).toHaveBeenCalledWith(
        expect.objectContaining({ paymentsReceivedCents: 10000 }),
        expect.objectContaining({ kind: "adjustment", direction: "subtract", amountText: "100", note: "Devolución", method: "cash", date: "2026-11-02" })
      )
    );
  });

  it("requires the actual method before arming a refund and retains the capture", async () => {
    await openAdjust({ ...order, paymentsReceivedCents: 10000 });
    fireEvent.change(screen.getByLabelText("Monto del ajuste"), { target: { value: "100" } });
    fireEvent.change(screen.getByLabelText("Motivo (obligatorio)"), { target: { value: "Devolución" } });
    fireEvent.click(screen.getByRole("button", { name: "Guardar ajuste" }));
    expect(await screen.findByText("Selecciona el método de devolución." )).toBeInTheDocument();
    expect(screen.getByLabelText("Monto del ajuste")).toHaveValue("100");
    expect(screen.queryByRole("button", { name: /Confirmar devolución de/ })).toBeNull();
    expect(store.registerOrderPayment).not.toHaveBeenCalled();
  });

  it("#288 with a pending legacy anticipo the hint connects Recibido with the cap and names both routes", async () => {
    // Fer's reported case: Recibido $500.00 (pending anticipo) vs cap $0.00 —
    // two numbers on one screen that read like a bug unless connected. With NO
    // payment evidence the motive parenthetical must not over-promise.
    await openAdjust({ ...order, deposit: 500 });
    expect(await screen.findByText(/Puedes restar hasta \$0\.00 — lo cobrado en este pedido/)).toBeInTheDocument();
    expect(screen.getByText(/anticipo previo de \$500\.00 se cuenta al recibir, no al restar/)).toBeInTheDocument();
    expect(screen.getByText(/se materializa con el primer cobro/)).toBeInTheDocument();
    // Real routes, named — no dead-end advice.
    expect(screen.getByText(/botón «Incidencia» de este pedido/)).toBeInTheDocument();
    expect(screen.getByText(/para corregir el anticipo, edítalo en el pedido\./)).toBeInTheDocument();
    expect(screen.queryByText(/te pedirá el motivo/)).toBeNull(); // sin evidencia, la edición es libre
  });

  it("#288 rare variant: finite accumulator + still-unmaterialized anticipo also connects the gap", async () => {
    // §2 of the issue: first record was an adjustment, so the accumulator is
    // finite while the anticipo never materialized — Recibido $600.00 vs cap
    // $100.00. With payment evidence, the motive parenthetical DOES apply.
    await openAdjust({ ...order, deposit: 500, paymentsReceivedCents: 10000 });
    expect(await screen.findByText(/Puedes restar hasta \$100\.00 — lo cobrado en este pedido/)).toBeInTheDocument();
    expect(screen.getByText(/anticipo previo de \$500\.00 se cuenta al recibir, no al restar/)).toBeInTheDocument();
    expect(screen.getByText(/te pedirá el motivo/)).toBeInTheDocument();
  });

  it("#288 without a pending anticipo the hint stays lean: no anticipo line, incidencia route named", async () => {
    await openAdjust({ ...order, paymentsReceivedCents: 10000 });
    expect(await screen.findByText(/Puedes restar hasta \$100\.00/)).toBeInTheDocument();
    expect(screen.queryByText(/se cuenta al recibir/)).toBeNull();
    expect(screen.queryByText(/corregir el anticipo/)).toBeNull();
    expect(screen.getByText(/botón «Incidencia» de este pedido/)).toBeInTheDocument();
  });
});

describe("#271 correcciones del anticipo visibles en Cobros", () => {
  it("lista cada corrección firmada con su motivo", async () => {
    store.payments = [];
    store.loadOrderPayments.mockReset().mockResolvedValue(undefined);
    const withCorrection = {
      ...order,
      paymentsReceivedCents: 10000,
      deposit: 100,
      depositCorrections: [{ from: 500, to: 100, note: "Anticipo capturado por error: era $100", by: "u1", at: "2026-11-09T02:00:00.000Z" }],
    };
    render(
      <ToastProvider>
        <OrderPaymentsSheet order={withCorrection} open onClose={() => {}} />
      </ToastProvider>
    );
    expect(await screen.findByText("Correcciones del anticipo")).toBeInTheDocument();
    expect(screen.getByText(/\$500\.00 → \$100\.00 — Anticipo capturado por error: era \$100 · 9\/11\/2026/)).toBeInTheDocument();
  });
});

// #455 r4 (UX): el anticipo previo no se cuenta dos veces siguiendo el propio
// diálogo. Escenario del dictamen: pedido de $1,500 con anticipo heredado de
// $1,500 — capturar el TOTAL como cobro crea "Recibido $3,000 · A favor $1,500".
describe("#455 r4 — anticipo sin doble conteo", () => {
  const inheritedOrder: Order = {
    ...order,
    deposit: 1500,
    // unmaterialized legacy anticipo (no flag, no records)
  };

  it("rechaza cobrar el total cuando el anticipo cubre parte — pide solo lo que falte", async () => {
    // Pedido $2,500 con anticipo heredado $1,500: la operadora sigue el texto
    // viejo y captura el TOTAL; el tope la guía a los $1,000 reales.
    const partial: Order = { ...inheritedOrder, items: [{ lineId: "l1", productName: "Caja adviento", quantity: 1, unitPrice: 2500, subtotal: 2500 }] };
    store.registerOrderPayment.mockClear();
    renderSheet(partial);
    await waitFor(() => expect(screen.getByRole("dialog", { name: /^Cobros del pedido/ })).toBeInTheDocument());
    fireEvent.change(screen.getByLabelText("Fecha del anticipo"), { target: { value: "2026-10-31" } });
    fireEvent.change(screen.getByLabelText("Método del anticipo"), { target: { value: "cash" } });
    fireEvent.change(screen.getByLabelText("Monto"), { target: { value: "2500" } });
    fireEvent.click(screen.getByRole("button", { name: "Registrar cobro" }));
    await waitFor(() => expect(screen.getByText(/solo lo que falte/i)).toBeInTheDocument());
    expect(store.registerOrderPayment).not.toHaveBeenCalled();
  });

  it("con el anticipo cubriendo todo, el formulario de cobro desaparece (el caso se cierra solo)", async () => {
    renderSheet(inheritedOrder);
    await waitFor(() => expect(screen.getByRole("dialog", { name: /^Cobros del pedido/ })).toBeInTheDocument());
    expect(screen.getByText(/no hay nada nuevo que cobrar/i)).toBeInTheDocument();
    expect(screen.queryByLabelText("Monto")).toBeNull();
  });
});


describe("#455 r5 — fechar el anticipo total capturado al crear", () => {
  const totalAnticipoOrder: Order = {
    ...order,
    deposit: 1500, // the TOTAL as anticipo; nothing left to collect
    paymentStatus: "paid",
    orderStatus: "delivered",
  };

  it("muestra la vía de registro de fecha y método cuando no falta cobrar nada", async () => {
    renderSheet(totalAnticipoOrder);
    const button = await screen.findByRole("button", { name: "Registrar fecha y método del anticipo" });
    // Sin fecha capturada no se puede registrar: nunca 'sin fecha' en el cierre.
    expect(button).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Fecha del anticipo"), { target: { value: "2026-11-04" } });
    fireEvent.change(screen.getByLabelText("Método del anticipo"), { target: { value: "cash" } });
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.click(button);
    await waitFor(() =>
      expect(store.materializeInheritedDeposit).toHaveBeenCalledWith(
        totalAnticipoOrder,
        { method: "cash", date: "2026-11-04" }
      )
    );
  });

  it("exige elegir el método y rechaza fechas futuras antes de materializar el anticipo", async () => {
    renderSheet(totalAnticipoOrder);
    const method = await screen.findByLabelText("Método del anticipo") as HTMLSelectElement;
    const date = await screen.findByLabelText("Fecha del anticipo") as HTMLInputElement;
    const button = await screen.findByRole("button", { name: "Registrar fecha y método del anticipo" });

    expect(method.value).toBe("");
    const tomorrow = new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10);
    fireEvent.change(date, { target: { value: tomorrow } });
    expect(date).toHaveAttribute("max");
    expect(button).toBeDisabled();

    fireEvent.change(date, { target: { value: "2026-11-04" } });
    expect(button).toBeDisabled();
    fireEvent.change(method, { target: { value: "transfer" } });
    expect(button).toBeEnabled();
  });

  it("un fallo del registro se muestra en español sin fingir éxito", async () => {
    store.materializeInheritedDeposit.mockRejectedValue(new Error("El anticipo ya está registrado."));
    renderSheet(totalAnticipoOrder);
    fireEvent.change(await screen.findByLabelText("Fecha del anticipo"), { target: { value: "2026-11-04" } });
    fireEvent.change(await screen.findByLabelText("Método del anticipo"), { target: { value: "cash" } });
    fireEvent.click(screen.getByRole("button", { name: "Registrar fecha y método del anticipo" }));
    await waitFor(() => expect(screen.getByText("El anticipo ya está registrado.")).toBeTruthy());
  });

  it("explica que una respuesta perdida pudo dejar guardado el movimiento y cómo comprobarlo", async () => {
    store.materializeInheritedDeposit.mockRejectedValue(Object.assign(new Error("internal [0]"), { code: "functions/internal" }));
    renderSheet(totalAnticipoOrder);
    fireEvent.change(await screen.findByLabelText("Fecha del anticipo"), { target: { value: "2026-11-04" } });
    fireEvent.change(await screen.findByLabelText("Método del anticipo"), { target: { value: "cash" } });
    fireEvent.click(screen.getByRole("button", { name: "Registrar fecha y método del anticipo" }));
    expect(await screen.findByText(/no pudimos confirmar el resultado.*revisa los cobros guardados antes de reintentar/i)).toBeInTheDocument();
    expect(screen.queryByText("internal [0]")).toBeNull();
  });
});

describe("#369 pedido cancelado: Cobros en modo consulta", () => {
  it("no ofrece registrar cobros; los ajustes firmados y la evidencia quedan", async () => {
    store.payments = [];
    store.loadOrderPayments.mockReset().mockResolvedValue(undefined);
    store.registerOrderPayment.mockReset().mockResolvedValue(undefined);
    const cancelled = {
      ...order,
      orderStatus: "cancelled" as const,
      paymentsReceivedCents: 12000,
    };
    render(
      <ToastProvider>
        <OrderPaymentsSheet order={cancelled} open onClose={() => {}} />
      </ToastProvider>
    );
    await screen.findByRole("heading", { name: /^Cobros del pedido/ });
    expect(screen.queryByRole("button", { name: "Registrar cobro" })).toBeNull();
    expect(screen.queryByLabelText("Monto")).toBeNull();
    expect(screen.getByText(/pedido cancelado/i)).toBeInTheDocument();
    // La vía de salida con evidencia (ajuste firmado) no es un cobro: queda.
    expect(screen.getByRole("button", { name: /Registrar ajuste o devolución/i })).toBeInTheDocument();
  });
});

describe("#689 anticipo previo parcial en pedido cancelado", () => {
  beforeEach(() => {
    store.authUser = { uid: "owner-1", role: "member" };
    store.payments = [];
    store.loadOrderPayments.mockReset().mockResolvedValue(undefined);
    store.registerOrderPayment.mockReset().mockResolvedValue(undefined);
    store.materializeInheritedDeposit.mockReset().mockResolvedValue(undefined);
  });

  it("registra primero la evidencia del anticipo y después permite devolver hasta lo recibido", async () => {
    const legacyCancelled: Order = {
      ...order,
      items: [{ lineId: "l1", productName: "Caja adviento", quantity: 1, unitPrice: 810, subtotal: 810 }],
      deposit: 500,
      orderStatus: "cancelled",
      paymentStatus: "partial",
    };
    const view = renderSheet(legacyCancelled);
    await screen.findByText("Por devolver");
    expect(screen.getByText("Por devolver").parentElement).toHaveTextContent("$500.00");
    expect(screen.getByText(/Registra su fecha y método antes de devolverlo/i)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Registrar ajuste o devolución/i })).toBeNull();

    fireEvent.change(screen.getByLabelText("Fecha del anticipo"), { target: { value: "2026-11-02" } });
    fireEvent.change(screen.getByLabelText("Método del anticipo"), { target: { value: "cash" } });
    fireEvent.click(screen.getByRole("button", { name: "Registrar fecha y método del anticipo" }));
    await waitFor(() => expect(store.materializeInheritedDeposit).toHaveBeenCalledWith(
      legacyCancelled,
      { method: "cash", date: "2026-11-02" }
    ));

    const materialized: Order = {
      ...legacyCancelled,
      paymentsReceivedCents: 50000,
      inheritedDepositMaterialized: true,
      paymentsRevision: 1,
    };
    store.payments = [{
      id: "inherited_deposit",
      orderId: legacyCancelled.id,
      storeId: legacyCancelled.storeId,
      date: "2026-11-02",
      method: "cash",
      kind: "payment",
      amount: 500,
      createdAt: "2026-11-02T12:00:00.000Z",
      createdBy: "owner-1",
    }];
    view.rerender(
      <ToastProvider>
        <OrderPaymentsSheet order={materialized} open onClose={() => {}} />
      </ToastProvider>
    );
    fireEvent.click(await screen.findByRole("button", { name: /Registrar ajuste o devolución/i }));
    expect(screen.getByText(/Puedes restar hasta \$500\.00/)).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("Monto del ajuste"), { target: { value: "500" } });
    fireEvent.change(screen.getByLabelText("Motivo (obligatorio)"), { target: { value: "Devolución del anticipo" } });
    fireEvent.change(screen.getByLabelText("Método de devolución"), { target: { value: "transfer" } });
    fireEvent.change(screen.getByLabelText("Fecha de devolución"), { target: { value: "2026-11-03" } });
    fireEvent.click(screen.getByRole("button", { name: "Guardar ajuste" }));
    fireEvent.click(await screen.findByRole("button", { name: /Confirmar devolución de \$500\.00/i }));
    await waitFor(() => expect(store.registerOrderPayment).toHaveBeenCalledWith(
      materialized,
      expect.objectContaining({ kind: "adjustment", direction: "subtract", amountText: "500", method: "transfer", date: "2026-11-03" })
    ));
  });
});


describe("#474 — confirmación explícita de la devolución (dinero sale)", () => {
  beforeEach(() => {
    store.payments = [];
    store.loadOrderPayments.mockReset().mockResolvedValue(undefined);
    store.registerOrderPayment.mockReset().mockResolvedValue(undefined);
    store.materializeInheritedDeposit.mockReset().mockResolvedValue(undefined);
  });
  const paid = { ...order, paymentsReceivedCents: 300000 } as Order;

  async function openAdjust() {
    renderSheet(paid);
    await waitFor(() => expect(screen.getByRole("button", { name: /Registrar ajuste o devolución/i })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: /Registrar ajuste o devolución/i }));
  }

  it("el primer toque ARMA con el monto nombrado y no registra; el segundo confirma", async () => {
    await openAdjust();
    fireEvent.change(screen.getByLabelText(/Monto del ajuste/i), { target: { value: "150" } });
    fireEvent.change(screen.getByLabelText("Motivo (obligatorio)"), { target: { value: "Devolución en efectivo" } });
    fireEvent.change(screen.getByLabelText("Método de devolución"), { target: { value: "cash" } });
    fireEvent.change(screen.getByLabelText("Fecha de devolución"), { target: { value: "2026-11-02" } });
    const saveBtn = screen.getByRole("button", { name: "Guardar ajuste" });
    fireEvent.click(saveBtn);
    // Armed, NOT saved: the button renames with the exact amount.
    expect(await screen.findByRole("button", { name: /Confirmar devolución de \$150\.00/i })).toBeInTheDocument();
    expect(store.registerOrderPayment).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: /Confirmar devolución de \$150\.00/i }));
    await waitFor(() => expect(store.registerOrderPayment).toHaveBeenCalledTimes(1));
    const input = store.registerOrderPayment.mock.calls[0][1];
    expect(input.kind).toBe("adjustment");
    expect(input.direction).toBe("subtract");
  });

  it("editar el monto tras armar DESARMA la confirmación (nunca confirma otro importe)", async () => {
    await openAdjust();
    fireEvent.change(screen.getByLabelText(/Monto del ajuste/i), { target: { value: "150" } });
    fireEvent.change(screen.getByLabelText("Motivo (obligatorio)"), { target: { value: "Devolución en efectivo" } });
    fireEvent.change(screen.getByLabelText("Método de devolución"), { target: { value: "cash" } });
    fireEvent.change(screen.getByLabelText("Fecha de devolución"), { target: { value: "2026-11-02" } });
    fireEvent.click(screen.getByRole("button", { name: "Guardar ajuste" }));
    expect(await screen.findByRole("button", { name: /Confirmar devolución de \$150\.00/i })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(/Monto del ajuste/i), { target: { value: "200" } });
    expect(screen.queryByRole("button", { name: /Confirmar devolución de/i })).toBeNull();
    expect(screen.getByRole("button", { name: "Guardar ajuste" })).toBeInTheDocument();
    expect(store.registerOrderPayment).not.toHaveBeenCalled();
  });

  it("un Sumar NO exige confirmación (dinero que entra, no sale)", async () => {
    await openAdjust();
    fireEvent.change(screen.getByLabelText(/Dirección/i), { target: { value: "add" } });
    fireEvent.change(screen.getByLabelText(/Monto del ajuste/i), { target: { value: "50" } });
    fireEvent.change(screen.getByLabelText("Motivo (obligatorio)"), { target: { value: "cobro missed en vivo" } });
    fireEvent.click(screen.getByRole("button", { name: "Guardar ajuste" }));
    await waitFor(() => expect(store.registerOrderPayment).toHaveBeenCalledTimes(1));
  });
});

describe("#474 QA — devolución en pedido cancelado (hallazgos de la revisora)", () => {
  beforeEach(() => {
    store.authUser = { uid: "owner-1", role: "member" };
    store.payments = [];
    store.loadOrderPayments.mockReset().mockResolvedValue(undefined);
    store.registerOrderPayment.mockReset().mockResolvedValue(undefined);
    store.materializeInheritedDeposit.mockReset().mockResolvedValue(undefined);
  });

  const cancelledOrder: Order = { ...order, orderStatus: "cancelled", paymentStatus: "partial", paymentsReceivedCents: 15000 };

  async function openAdjust() {
    const button = await screen.findByRole("button", { name: /Registrar ajuste o devolución/i });
    await waitFor(() => expect(button).toBeEnabled()); // still loading right after mount
    fireEvent.click(button);
    await screen.findByText(/Los ajustes no borran cobros/i);
  }

  it("una colega miembro NO ve «Registrar ajuste o devolución» en un pedido cancelado", async () => {
    store.authUser = { uid: "member-1", role: "member" };
    store.payments = [transfer(150, "2026-11-01", "p1")];
    renderSheet(cancelledOrder);
    await screen.findByText(/Pedido cancelado/i);
    expect(screen.queryByRole("button", { name: /Registrar ajuste o devolución/i })).toBeNull();
  });

  it("la dueña SÍ registra: dos toques sobre el pedido CANCELADO (escenario real de #474)", async () => {
    store.authUser = { uid: "owner-1", role: "member" };
    store.payments = [transfer(150, "2026-11-01", "p1")];
    renderSheet(cancelledOrder);
    await openAdjust();
    fireEvent.change(screen.getByLabelText("Monto del ajuste"), { target: { value: "150" } });
    fireEvent.change(screen.getByLabelText(/Motivo/), { target: { value: "Devolución en efectivo" } });
    fireEvent.change(screen.getByLabelText("Método de devolución"), { target: { value: "cash" } });
    fireEvent.change(screen.getByLabelText("Fecha de devolución"), { target: { value: "2026-11-02" } });
    fireEvent.click(screen.getByRole("button", { name: /Guardar ajuste/i })); // primer toque: arma
    const confirm = await screen.findByRole("button", { name: /Confirmar devolución de \$150\.00/i });
    fireEvent.click(confirm); // segundo toque: registra
    await waitFor(() => expect(store.registerOrderPayment).toHaveBeenCalledTimes(1));
    expect(await screen.findByText("Devolución registrada")).toBeInTheDocument();
  });

  it("reusa el mismo registro de devolución si un reintento ocurre después de un fallo", async () => {
    store.registerOrderPayment.mockRejectedValueOnce(new Error("Falla temporal de prueba"));
    store.payments = [transfer(150, "2026-11-01", "p1")];
    renderSheet(cancelledOrder);
    await openAdjust();
    fireEvent.change(screen.getByLabelText("Monto del ajuste"), { target: { value: "50" } });
    fireEvent.change(screen.getByLabelText(/Motivo/), { target: { value: "Devolución para reintento" } });
    fireEvent.change(screen.getByLabelText("Método de devolución"), { target: { value: "transfer" } });
    fireEvent.change(screen.getByLabelText("Fecha de devolución"), { target: { value: "2026-11-02" } });

    fireEvent.click(screen.getByRole("button", { name: "Guardar ajuste" }));
    fireEvent.click(await screen.findByRole("button", { name: /Confirmar devolución de \$50\.00/i }));
    expect(await screen.findByText("Falla temporal de prueba")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Guardar ajuste" }));
    fireEvent.click(await screen.findByRole("button", { name: /Confirmar devolución de \$50\.00/i }));
    await waitFor(() => expect(store.registerOrderPayment).toHaveBeenCalledTimes(2));

    const first = store.registerOrderPayment.mock.calls[0][1];
    const retry = store.registerOrderPayment.mock.calls[1][1];
    expect(retry).toMatchObject({ kind: "adjustment", direction: "subtract", method: "transfer", date: "2026-11-02" });
    expect(first.id).toBe(retry.id);
  });

  it("shows a cancelled order's refund obligation and excludes it from total collection", async () => {
    const previousOrder: Order = {
      ...order,
      id: "older-order",
      items: [{ lineId: "old-line", productName: "Aretes", quantity: 1, unitPrice: 40, subtotal: 40 }],
      orderStatus: "confirmed",
      paymentStatus: "unpaid",
      createdAt: "2026-10-01T00:00:00.000Z",
    };
    store.state.orders = [previousOrder];
    store.payments = [transfer(100, "2026-11-01", "p1")];
    const cancelled: Order = {
      ...order,
      customerName: "Clienta de prueba",
      orderStatus: "cancelled",
      paymentStatus: "partial",
      paymentsReceivedCents: 10000,
    };
    renderSheet(cancelled);

    const refundSummary = await screen.findByText("Por devolver");
    expect(screen.getByRole("dialog", { name: "Cobros del pedido #O1" })).toBeInTheDocument();
    expect(screen.getByText("Cliente: Clienta de prueba")).toBeInTheDocument();
    expect(refundSummary.parentElement).toHaveTextContent("$100.00");
    expect(screen.getByText("Total recibido").parentElement).toHaveTextContent("$100.00");
    expect(screen.getByText("Devuelto").parentElement).toHaveTextContent("$0.00");
    const priorDebts = screen.getByRole("group", { name: "Adeudos anteriores de la clienta" });
    expect(priorDebts).toHaveTextContent("Por cobrar en total");
    expect(priorDebts).toHaveTextContent("$40.00");
    expect(priorDebts).not.toHaveTextContent("$90.00");
  });

  it("separa el total recibido, lo ya devuelto y lo que falta tras una devolución parcial", async () => {
    store.payments = [
      transfer(100, "2026-11-01", "received"),
      {
        id: "refund-partial",
        orderId: "o1",
        storeId: "s1",
        date: "2026-11-02",
        method: "transfer",
        kind: "adjustment",
        amount: -25,
        note: "Devolución parcial",
        createdAt: "2026-11-02T12:00:00.000Z",
        createdBy: "owner-1",
      },
    ];
    renderSheet({
      ...order,
      orderStatus: "cancelled",
      paymentStatus: "partial",
      paymentsReceivedCents: 7500,
    });

    expect((await screen.findByText("Total recibido")).parentElement).toHaveTextContent("$100.00");
    expect(screen.getByText("Devuelto").parentElement).toHaveTextContent("$25.00");
    expect(screen.getByText("Por devolver").parentElement).toHaveTextContent("$75.00");
  });

  it("includes an already executed incident refund in the cancelled order breakdown", async () => {
    const incident = {
      id: "incident-refund-25",
      lineId: "l1",
      productName: "Caja adviento",
      quantity: 1,
      reason: "Pieza dañada",
      originalUnitPriceCents: 2500,
      resolution: { kind: "refund" as const, saleAdjustmentUnitCents: 2500, refundOwedCents: 2500, destination: "refund_pending" as const },
      events: [{ id: "incident-confirmed", at: "2026-11-02T12:00:00.000Z", by: "owner-1", kind: "confirmed" as const, detail: { refundExecutedCents: 2500 } }],
    };
    renderSheet({
      ...order,
      orderStatus: "cancelled",
      paymentStatus: "partial",
      paymentsReceivedCents: 10000,
      creditConsumedCents: 1000,
      incidents: [incident],
    });

    expect((await screen.findByText("Total recibido")).parentElement).toHaveTextContent("$100.00");
    expect(screen.getByText("Devuelto").parentElement).toHaveTextContent("$25.00");
    expect(screen.getByText("Por devolver").parentElement).toHaveTextContent("$65.00");
  });

  it("no presenta como completo el desglose de devoluciones mientras carga su evidencia", async () => {
    let finishLoading!: () => void;
    store.loadOrderPayments.mockImplementation(() => new Promise<void>((resolve) => { finishLoading = resolve; }));
    store.payments = [
      transfer(100, "2026-11-01", "received"),
      { id: "refund", orderId: "o1", storeId: "s1", date: "2026-11-02", method: "transfer", kind: "adjustment", amount: -25, note: "Devolución", createdAt: "2026-11-02T12:00:00.000Z", createdBy: "owner-1" },
    ];
    renderSheet({ ...order, orderStatus: "cancelled", paymentStatus: "partial", paymentsReceivedCents: 7500 });

    expect((await screen.findByText("Total recibido")).parentElement).toHaveTextContent("Cargando");
    expect(screen.getByText("Devuelto").parentElement).toHaveTextContent("Cargando");
    expect(screen.getByText("Por devolver").parentElement).toHaveTextContent("$75.00");

    await act(async () => finishLoading());
    expect(screen.getByText("Total recibido").parentElement).toHaveTextContent("$100.00");
    expect(screen.getByText("Devuelto").parentElement).toHaveTextContent("$25.00");
  });

  it("marca el desglose como no disponible si falla la lectura de la evidencia", async () => {
    store.loadOrderPayments.mockRejectedValue(new Error("sin conexión"));
    store.payments = [transfer(100, "2026-11-01", "received")];
    renderSheet({ ...order, orderStatus: "cancelled", paymentStatus: "partial", paymentsReceivedCents: 7500 });

    expect(await screen.findByText(/El total recibido y devuelto no está disponible/i)).toBeInTheDocument();
    expect(screen.getByText("Total recibido").parentElement).toHaveTextContent("No disponible");
    expect(screen.getByText("Devuelto").parentElement).toHaveTextContent("No disponible");
    expect(screen.getByRole("button", { name: "Volver a cargar cobros" })).toBeInTheDocument();
  });

  it("MAYOR: «Cancelar» desarma — reabrir el formulario nunca hereda la confirmación", async () => {
    store.authUser = { uid: "owner-1", role: "member" };
    store.payments = [transfer(150, "2026-11-01", "p1")];
    renderSheet({ ...order, paymentsReceivedCents: 15000 });
    await openAdjust();
    fireEvent.change(screen.getByLabelText("Monto del ajuste"), { target: { value: "150" } });
    fireEvent.change(screen.getByLabelText(/Motivo/), { target: { value: "Devolución en efectivo" } });
    fireEvent.change(screen.getByLabelText("Método de devolución"), { target: { value: "cash" } });
    fireEvent.change(screen.getByLabelText("Fecha de devolución"), { target: { value: "2026-11-02" } });
    fireEvent.click(screen.getByRole("button", { name: /Guardar ajuste/i }));
    await screen.findByRole("button", { name: /Confirmar devolución de \$150\.00/i });
    fireEvent.click(screen.getByRole("button", { name: "Cancelar" }));
    await openAdjust();
    expect(screen.queryByRole("button", { name: /Confirmar devolución de/i })).toBeNull();
    expect(screen.getByRole("button", { name: /Guardar ajuste/i })).toBeTruthy();
    expect(store.registerOrderPayment).not.toHaveBeenCalled();
  });

  it("menor: el primer toque con motivo vacío no arma y explica el motivo obligatorio", async () => {
    store.authUser = { uid: "owner-1", role: "member" };
    store.payments = [transfer(150, "2026-11-01", "p1")];
    renderSheet({ ...order, paymentsReceivedCents: 15000 });
    await openAdjust();
    fireEvent.change(screen.getByLabelText("Monto del ajuste"), { target: { value: "150" } });
    fireEvent.click(screen.getByRole("button", { name: /Guardar ajuste/i }));
    expect(await screen.findByText("Escribe el motivo del ajuste.")).toBeTruthy();
    expect(screen.getByRole("button", { name: /Guardar ajuste/i })).toBeTruthy();
    expect(store.registerOrderPayment).not.toHaveBeenCalled();
  });
});
