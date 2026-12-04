// @vitest-environment jsdom
import { describe, it, expect, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { OrderCard } from "./OrderCard";
import { ToastProvider } from "../../design-system";
import { orderReference } from "../../lib/orders";
import type { Order, OrderIncident } from "../../types";

// #715: la misión de operadora reportó que tocar la zona donde vivía
// «Incidencia» en una tarjeta CANCELADA abría el diálogo de otro pedido.
// El cableado es por tarjeta (estado propio), no por posición; este contrato
// lo fija: cada acción de cada tarjeta referencia su propio pedido, la hoja
// lo identifica en su título, y una cancelada sin incidencias no ofrece el
// botón (sin zona muerta que preste al pulso).

vi.mock("../../app/StoreProvider", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../app/StoreProvider")>();
  return {
    ...actual,
    useStore: () => ({
      state: {
        stores: [], orders: [], payments: [], purchases: [],
        customers: [
          { id: "cA", storeId: "store_olivia", name: "Ana Torres" },
          { id: "cB", storeId: "store_olivia", name: "Berta Ruiz" },
        ],
        products: [],
      },
      activeStore: null,
    }),
  };
});

const incident = {
  id: "i-1",
  productId: "p1", productName: "Anillo", quantity: 1, reason: "piedra floja",
  originalUnitPriceCents: 12000, status: "open", createdAt: "", createdBy: "u1", events: [],
} as unknown as OrderIncident;

const activa: Order = {
  id: "o_activa", storeId: "store_olivia", customerId: "cA",
  items: [{ productName: "Collar", quantity: 1, unitPrice: 500, subtotal: 500 }],
  deposit: 0, orderStatus: "ready", paymentStatus: "unpaid",
  createdAt: "2026-11-08T00:00:00.000Z", updatedAt: "2026-11-08T00:00:00.000Z",
} as unknown as Order;

const canceladaConIncidencia: Order = {
  ...activa, id: "o_cancelada", customerId: "cB", orderStatus: "cancelled", incidents: [incident],
} as unknown as Order;

const canceladaLimpia: Order = {
  ...activa, id: "o_limpia", orderStatus: "cancelled",
} as unknown as Order;

describe("#715 — asociación por dato, no por posición", () => {
  it("el diálogo de cada tarjeta identifica su propio pedido en el título", () => {
    render(
      <ToastProvider>
        <OrderCard order={activa} onEdit={() => {}} />
        <OrderCard order={canceladaConIncidencia} onEdit={() => {}} />
      </ToastProvider>
    );
    const botones = screen.getAllByRole("button", { name: /Incidencia/ });
    expect(botones).toHaveLength(2);

    // Referencias derivadas de la MISMA función de producción: el contrato
    // fija el cableado, no el formato interno de orderReference.
    const refActiva = orderReference(activa.id);
    const refCancelada = orderReference(canceladaConIncidencia.id);

    // Tarjeta activa: su hoja habla de SU clienta.
    fireEvent.click(botones[0]);
    expect(screen.getByText(new RegExp(`Incidencia del pedido #${refActiva} · Ana Torres`))).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /^Cerrar$/ }));

    // Tarjeta cancelada con incidencia: SU clienta, no la de la vecina.
    fireEvent.click(botones[1]);
    // La hoja abierta habla de la clienta de ESTA tarjeta; la vecina (Ana)
    // sólo existe en su propia tarjeta, no en la hoja.
    const hoja = screen.getByText(new RegExp(`Incidencia del pedido #${refCancelada} · Berta Ruiz`)).closest('[role="dialog"], section, aside, body');
    expect(hoja?.textContent ?? "").not.toContain("Ana Torres");
  });

  it("el cuerpo de la tarjeta no actúa como hitbox; el botón explícito abre solo el pedido elegido", () => {
    const openCancelled = vi.fn();
    const openActive = vi.fn();
    render(
      <ToastProvider>
        <OrderCard order={canceladaLimpia} onEdit={openCancelled} />
        <OrderCard order={activa} onEdit={openActive} />
      </ToastProvider>
    );

    fireEvent.click(screen.getByRole("heading", { name: new RegExp(`#${orderReference(canceladaLimpia.id)} · Ana Torres`) }));
    expect(openCancelled).not.toHaveBeenCalled();
    expect(openActive).not.toHaveBeenCalled();

    const editButtons = screen.getAllByRole("button", { name: "Editar pedido" });
    expect(editButtons).toHaveLength(2);
    fireEvent.click(editButtons[1]);
    expect(openCancelled).not.toHaveBeenCalled();
    expect(openActive).toHaveBeenCalledTimes(1);
  });

  it("una cancelada sin incidencias no ofrece el botón: no hay zona prestada al pulso", () => {
    render(
      <ToastProvider>
        <OrderCard order={canceladaLimpia} onEdit={() => {}} />
      </ToastProvider>
    );
    expect(screen.queryByRole("button", { name: /Incidencia/ })).toBeNull();
  });
});
