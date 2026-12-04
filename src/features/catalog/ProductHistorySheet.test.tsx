// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Order, PointEntry, PointOfSale, Product, Purchase } from "../../types";
import { ProductHistorySheet } from "./ProductHistorySheet";

const product: Product = {
  id: "p1", storeId: "s1", name: "Anillo Aurora", category: "jewelry", isPublic: false,
  sku: "AN-1", quantityOnHand: 3, createdAt: "2026-11-01", updatedAt: "2026-11-02",
  variants: [{ id: "gold", color: "Dorado", quantityOnHand: 3, photos: [], createdAt: "", updatedAt: "" }],
};
const purchase: Purchase = {
  id: "purchase-exact", storeId: "s1", date: "2026-11-01", status: "received", receivedAt: "2026-11-02T12:00:00Z",
  lines: [{ productId: "p1", variantId: "gold", name: "Anillo Aurora", quantity: 3, unitCost: 100 }],
  subtotal: 300, totalConfirmed: 300, createdAt: "2026-11-01", updatedAt: "2026-11-02",
};
const order: Order = {
  id: "order-exact", storeId: "s1", customerId: "c1", items: [{ productId: "p1", variantId: "gold", productName: "Anillo Aurora", quantity: 2, unitPrice: 100, subtotal: 200 }], deposit: 0, orderStatus: "confirmed",
  paymentStatus: "unpaid", createdAt: "2026-11-01", updatedAt: "2026-11-04",
  deliveries: [{ id: "delivery-1", orderId: "order-exact", storeId: "s1", deliveredAt: "2026-11-04", recordedAt: "2026-11-04T12:00:00Z", by: "u1", lines: [{ productId: "p1", variantId: "gold", quantity: 1 }] }],
};

afterEach(cleanup);

describe("ProductHistorySheet", () => {
  it("shows current stock separately from verified source events and links to each exact source", () => {
    render(<ProductHistorySheet product={product} purchases={[purchase]} orders={[order]} onClose={vi.fn()} />);

    expect(screen.getByText("Físico").nextElementSibling).toHaveTextContent("4");
    expect(screen.getByText("Comprometido").nextElementSibling).toHaveTextContent("1");
    expect(screen.getByText("Disponible").nextElementSibling).toHaveTextContent("3");
    expect(screen.getByText(/Cobertura parcial/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Compra sin folio" })).toHaveAttribute("href", "/productos/compras?abrir=purchase-exact");
    expect(screen.getByRole("link", { name: "Pedido #REXACT" })).toHaveAttribute("href", "/pedidos/order-exact/ver");
  });

  it("uses the point name as the visible reference while preserving the exact point route", () => {
    const entry: PointEntry = {
      id: "entry-exact", storeId: "s1", pointId: "point_olivia_centro", productId: "p1",
      productName: "Anillo Aurora", entryDate: "2026-11-01", quantity: 2, consumedQty: 0,
      markedPriceCents: 10000, createdAt: "2026-11-01", updatedAt: "2026-11-01",
    };
    const point: PointOfSale = {
      id: "point_olivia_centro", storeId: "s1", name: "Mostrador Centro", active: true,
      createdAt: "2026-01-01", updatedAt: "2026-01-01",
    };
    render(<ProductHistorySheet product={product} purchases={[]} orders={[]} pointEntries={[entry]} points={[point]} onClose={vi.fn()} />);

    expect(screen.getByRole("link", { name: "Mostrador Centro" })).toHaveAttribute("href", "/ventas/puntos/point_olivia_centro");
  });

  it("filters the timeline by type and date without changing the current balances", () => {
    render(<ProductHistorySheet product={product} purchases={[purchase]} orders={[order]} onClose={vi.fn()} />);

    fireEvent.change(screen.getByLabelText("Tipo"), { target: { value: "delivery" } });
    expect(screen.queryByText("Compra recibida · Dorado")).not.toBeInTheDocument();
    expect(screen.getByText("Entrega a clienta · Dorado")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Desde"), { target: { value: "2026-11-05" } });
    expect(screen.getByText("No hay movimientos que coincidan con estos filtros.")).toBeInTheDocument();
    expect(screen.getByText("Físico").nextElementSibling).toHaveTextContent("4");
  });

  it("explains when the product has no verifiable history", () => {
    render(<ProductHistorySheet product={product} purchases={[]} orders={[]} onClose={vi.fn()} />);
    expect(screen.getByText("No hay movimientos verificables guardados para esta ficha.")).toBeInTheDocument();
  });

  it("keeps all three balance labels visible when physical stock is missing", () => {
    const untracked = { ...product, quantityOnHand: undefined, variants: undefined };
    render(<ProductHistorySheet product={untracked} purchases={[]} orders={[{
      ...order, orderStatus: "confirmed", deliveries: undefined,
    }]} onClose={vi.fn()} />);

    expect(screen.getByText("Físico").nextElementSibling).toHaveTextContent("Sin dato");
    expect(screen.getByText("Comprometido").nextElementSibling).toHaveTextContent("2");
    expect(screen.getByText("Disponible").nextElementSibling).toHaveTextContent("No calculable");
  });
});
