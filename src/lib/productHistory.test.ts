import { describe, expect, it } from "vitest";
import type { Order, PointEntry, PointOfSale, PointOperation, Product, Purchase } from "../types";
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

  it("uses visible order references and purchase names or folios instead of ID prefixes", () => {
    const purchases = [
      purchase("purchase-name", { name: "Proveedor Aurora", supplierOrder: "FOLIO-IGNORADO" }),
      purchase("purchase-order-folio", { name: " ", supplierOrder: " F-172 " }),
      purchase("purchase-ticket-folio", { name: "", supplierOrder: "", tickets: [{ id: "ticket-1", folio: "T-291", totalConfirmed: 300 }] }),
      purchase("purchase-no-folio", { name: "", supplierOrder: "", tickets: [] }),
    ];
    const deliveredOrder = (id: string) => order({
      id,
      deliveries: [{
        id: `delivery-${id}`, orderId: id, storeId: "store-1", deliveredAt: "2026-11-03",
        recordedAt: "2026-11-04", by: "user-1", lines: [{ productId: "watch-1", quantity: 1 }],
      }],
    });

    const events = productHistoryEvents(product, purchases, [deliveredOrder("order_DC1597"), deliveredOrder("order_AB1077")]);

    expect(events.filter((event) => event.kind === "purchase").map((event) => event.sourceLabel)).toEqual([
      "Proveedor Aurora", "F-172", "T-291", "Compra sin folio",
    ]);
    expect(events.filter((event) => event.kind === "delivery").map((event) => event.sourceLabel)).toEqual([
      "Pedido #DC1597", "Pedido #AB1077",
    ]);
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

  it("includes point stocking, sales, write-offs and withdrawals from persisted point records", () => {
    const entries: PointEntry[] = [{
      id: "entry-1", storeId: "store-1", pointId: "point-1", productId: "watch-1", variantId: "gold",
      productName: "Reloj Aurora", variantColor: "Dorado", entryDate: "2026-11-08", quantity: 5,
      consumedQty: 3, markedPriceCents: 10000, createdAt: "2026-11-08T12:00:00Z", updatedAt: "2026-11-08T12:00:00Z",
    }];
    const operations: PointOperation[] = [
      { id: "stock-1", storeId: "store-1", pointId: "point-1", kind: "surtido", units: 5, confirmedBy: "u1", confirmedAt: "2026-11-08T12:00:00Z" },
      { id: "cut-1", storeId: "store-1", pointId: "point-1", kind: "corte", effectiveDate: "2026-11-09", status: "cobrado", lines: [{ productId: "watch-1", variantId: "gold", markedPriceCents: 10000, soldQty: 2 }], writeOffs: [{ productId: "watch-1", variantId: "gold", markedPriceCents: 10000, qty: 1, reason: "Dañado" }], confirmedBy: "u1", confirmedAt: "2026-11-09T12:00:00Z" },
      { id: "withdraw-1", storeId: "store-1", pointId: "point-1", kind: "retiro", entryAllocations: [{ entryId: "entry-1", quantity: 1 }], confirmedBy: "u1", confirmedAt: "2026-11-10T12:00:00Z" },
      { id: "foreign-cut", storeId: "store-2", pointId: "point-1", kind: "corte", lines: [{ productId: "watch-1", markedPriceCents: 1, soldQty: 99 }], confirmedBy: "u1", confirmedAt: "2026-11-09" },
    ];

    const events = productHistoryEvents(product, [], [], entries, operations);

    expect(events.map(({ title, quantity, direction }) => [title, quantity, direction])).toEqual([
      ["Retiro de punto", 1, "entrada"],
      ["Venta en punto", 2, "salida"],
      ["Baja en punto", 1, "baja"],
      ["Surtido en punto", 5, "salida"],
    ]);
    expect(events.every((event) => event.sourcePath.includes("point-1"))).toBe(true);
  });

  it("uses saved point names and operation kinds as readable source references", () => {
    const entries: PointEntry[] = [{
      id: "entry-1", storeId: "store-1", pointId: "point_olivia_centro", productId: "watch-1",
      productName: "Reloj Aurora", entryDate: "2026-11-08", quantity: 5, consumedQty: 0,
      markedPriceCents: 10000, createdAt: "2026-11-08T12:00:00Z", updatedAt: "2026-11-08T12:00:00Z",
    }];
    const operations: PointOperation[] = [{
      id: "operation_corte_2026_11_09", storeId: "store-1", pointId: "point_olivia_centro", kind: "corte",
      effectiveDate: "2026-11-09", lines: [{ productId: "watch-1", markedPriceCents: 10000, soldQty: 2 }],
      confirmedBy: "u1", confirmedAt: "2026-11-09T12:00:00Z",
    }, {
      id: "operation_retiro_2026_11_10", storeId: "store-1", pointId: "point_olivia_centro", kind: "retiro",
      entryAllocations: [{ entryId: "entry-1", quantity: 1 }], confirmedBy: "u1", confirmedAt: "2026-11-10T12:00:00Z",
    }];
    const points: PointOfSale[] = [{
      id: "point_olivia_centro", storeId: "store-1", name: "Mostrador Centro", active: true,
      createdAt: "2026-01-01", updatedAt: "2026-01-01",
    }];

    const events = productHistoryEvents(product, [], [], entries, operations, points);

    expect(events.find((event) => event.title === "Surtido en punto")?.sourceLabel).toBe("Mostrador Centro");
    expect(events.find((event) => event.title === "Venta en punto")?.sourceLabel).toBe("Mostrador Centro · Corte");
    expect(events.find((event) => event.title === "Retiro de punto")?.sourceLabel).toBe("Mostrador Centro · Retiro");
    expect(events.every((event) => !event.sourceLabel.includes("point_"))).toBe(true);
    expect(events.some((event) => event.sourcePath === "/ventas/puntos/point_olivia_centro")).toBe(true);
  });

  it("disambiguates points that share a saved name using their exact IDs", () => {
    const entries: PointEntry[] = ["point_olivia_centro", "point_olivia_norte"].map((pointId, index) => ({
      id: `entry-${index}`, storeId: "store-1", pointId, productId: "watch-1", productName: "Reloj Aurora",
      entryDate: "2026-11-08", quantity: 1, consumedQty: 0, markedPriceCents: 10000,
      createdAt: "2026-11-08T12:00:00Z", updatedAt: "2026-11-08T12:00:00Z",
    }));
    const points: PointOfSale[] = entries.map((entry) => ({
      id: entry.pointId, storeId: "store-1", name: "Mostrador", active: true,
      createdAt: "2026-01-01", updatedAt: "2026-01-01",
    }));
    const events = productHistoryEvents(product, [], [], entries, [], points);

    expect(events.map((event) => event.sourceLabel).sort()).toEqual([
      "Mostrador (point_olivia_centro)", "Mostrador (point_olivia_norte)",
    ]);
  });

  it("shows a persisted cancellation as status evidence without inventing a movement or date", () => {
    const events = productHistoryEvents(product, [], [order({
      orderStatus: "cancelled",
      items: [{ lineId: "line-1", productId: "watch-1", productName: "Reloj Aurora", quantity: 2, unitPrice: 100, subtotal: 200 }],
    })]);

    expect(events).toContainEqual(expect.objectContaining({
      kind: "cancellation", title: "Pedido cancelado", sourceId: "order-1", sourceLabel: "Pedido #ORDER1", sourcePath: "/pedidos/order-1/ver",
    }));
    expect(events[0]).not.toHaveProperty("quantity");
    expect(events[0]).not.toHaveProperty("effectiveAt");
  });

  it("omits fractional and unsafe quantities instead of presenting them as piece movements", () => {
    const events = productHistoryEvents(product, [
      purchase("fractional-purchase", { lines: [{ productId: "watch-1", name: "Reloj Aurora", quantity: 1.5, unitCost: 100 }] }),
      purchase("unsafe-purchase", { id: "unsafe-purchase", lines: [{ productId: "watch-1", name: "Reloj Aurora", quantity: Number.MAX_SAFE_INTEGER + 1, unitCost: 100 }] }),
    ], [order({ deliveries: [{
      id: "fractional-delivery", orderId: "order-1", storeId: "store-1", deliveredAt: "2026-11-03",
      recordedAt: "2026-11-04", by: "user-1", lines: [{ productId: "watch-1", quantity: 0.5 }],
    }] })], [{
      id: "fractional-entry", storeId: "store-1", pointId: "point-1", productId: "watch-1",
      productName: "Reloj Aurora", entryDate: "2026-11-08", quantity: 1.25, consumedQty: 0,
      markedPriceCents: 10000, createdAt: "2026-11-08", updatedAt: "2026-11-08",
    }], [{
      id: "fractional-cut", storeId: "store-1", pointId: "point-1", kind: "corte",
      lines: [{ productId: "watch-1", markedPriceCents: 10000, soldQty: 1.5 }],
      confirmedBy: "user-1", confirmedAt: "2026-11-09",
    }]);

    expect(events).toEqual([]);
  });
});
