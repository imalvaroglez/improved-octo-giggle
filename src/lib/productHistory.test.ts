import { describe, expect, it } from "vitest";
import type { Order, Product, Purchase } from "../types";
import { productHistoryEvents } from "./productHistory";

const product: Product = {
  id: "watch-1", storeId: "store-1", name: "Reloj Aurora", category: "other", isPublic: false,
  quantityOnHand: 2, createdAt: "2026-01-01", updatedAt: "2026-01-01",
  variants: [{ id: "gold", color: "Dorado", quantityOnHand: 2, photos: [], createdAt: "", updatedAt: "" }],
};

function purchase(id: string, overrides: Partial<Purchase> = {}): Purchase {
  return {
    id, storeId: "store-1", date: "2026-11-01", status: "received", receivedAt: "2026-11-02T12:00:00Z",
    lines: [{ productId: "watch-1", variantId: "gold", name: "Reloj Aurora", quantity: 3, unitCost: 100 }],
    subtotal: 300, totalConfirmed: 300, createdAt: "2026-11-01", updatedAt: "2026-11-02", ...overrides,
  };
}

function order(overrides: Partial<Order> = {}): Order {
  return {
    id: "order-1", storeId: "store-1", customerId: "customer-1", items: [], deposit: 0,
    orderStatus: "delivered", paymentStatus: "unpaid", createdAt: "2026-11-01", updatedAt: "2026-11-03", ...overrides,
  };
}

describe("productHistoryEvents", () => {
  it("matches by store and product ID, shows receipt and delivery dates separately, and keeps variant identity", () => {
    const events = productHistoryEvents(product, [
      purchase("receipt"),
      purchase("another-product", { id: "other-product", lines: [{ productId: "different-id", name: "Reloj Aurora", quantity: 99, unitCost: 1 }] }),
      purchase("another-store", { id: "another-store", storeId: "store-2" }),
      purchase("draft", { id: "draft", status: "draft" }),
    ], [order({
      deliveries: [
        { id: "delivery-1", orderId: "order-1", storeId: "store-1", deliveredAt: "2026-11-03", recordedAt: "2026-11-04T10:00:00Z", by: "user-1", lines: [{ productId: "watch-1", variantId: "gold", quantity: 1 }] },
      ],
    }), order({
      id: "foreign-order", storeId: "store-2",
      deliveries: [{ id: "foreign-delivery", orderId: "foreign-order", storeId: "store-2", deliveredAt: "2026-11-03", recordedAt: "2026-11-04T10:00:00Z", by: "user-1", lines: [{ productId: "watch-1", variantId: "gold", quantity: 50 }] }],
    })]);

    expect(events).toHaveLength(2);
    expect(events.map((event) => event.title)).toEqual(["Entrega a clienta", "Compra recibida"]);
    expect(events[0]).toMatchObject({ quantity: 1, effectiveAt: "2026-11-03", recordedAt: "2026-11-04T10:00:00Z", variantId: "gold", variantLabel: "Dorado" });
    expect(events[1]).toMatchObject({ quantity: 3, effectiveAt: "2026-11-01", recordedAt: "2026-11-02T12:00:00Z", direction: "entrada" });
  });

  it("does not double count a retried delivery ID and marks legacy purchase dates as incomplete evidence", () => {
    const legacy = purchase("legacy", { status: undefined, receivedAt: undefined });
    const delivery = { id: "delivery-1", orderId: "order-1", storeId: "store-1", deliveredAt: "2026-11-03", recordedAt: "2026-11-04", by: "user-1", lines: [{ productId: "watch-1", quantity: 1 }] };
    const events = productHistoryEvents(product, [legacy], [order({ deliveries: [delivery, delivery] })]);

    expect(events).toHaveLength(2);
    expect(events.find((event) => event.kind === "purchase")?.note).toMatch(/no se conserva la fecha de registro/);
    expect(events.find((event) => event.kind === "delivery")?.quantity).toBe(1);
  });

  it("shows supported incident movements without claiming quarantine as sellable stock", () => {
    const events = productHistoryEvents(product, [], [order({
      incidents: [{
        id: "incident-1", productId: "watch-1", variantId: "gold", variantColor: "Dorado",
        productName: "Reloj Aurora", quantity: 1, reason: "Dañado", originalUnitPriceCents: 10000,
        events: [
          { id: "confirm", kind: "confirmed", at: "2026-11-05T12:00:00Z", by: "user-1" },
          { id: "return", kind: "returned_to_sale", at: "2026-11-06T12:00:00Z", by: "user-1" },
          { id: "writeoff", kind: "written_off", at: "2026-11-07T12:00:00Z", by: "user-1" },
        ],
      }],
    })]);

    expect(events.map((event) => [event.title, event.direction])).toEqual([
      ["Pieza dada de baja", "baja"],
      ["Pieza devuelta a existencia", "entrada"],
      ["Pieza recibida en cuarentena", "cuarentena"],
    ]);
    expect(events[2].note).toContain("No se suma a existencia disponible");
  });
});
