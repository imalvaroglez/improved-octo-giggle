import { describe, it, expect } from "vitest";
import {
  weightedAverageCost,
  applyPurchaseLines,
  committedForProduct,
  committedBreakdownForProduct,
  stockDimensionKey,
  reservationDeltas,
  reservationDeltasForOrderChange,
  DEFAULT_LOW_STOCK_AT,
  effectiveLowStockAt,
  stockAlertLevel,
  shortageByDimension,
  attributeShortageToLines,
  projectedShortageByDimension,
  attributeProjectedShortageToLines,
  stockAlertText,
  colorLevelLineMoves,
} from "./inventory";
import type { Product, PurchaseLine, Order, OrderItem } from "../types";

describe("weightedAverageCost", () => {
  it("returns the new unit cost when there is no existing stock", () => {
    expect(weightedAverageCost(undefined, 0, 5, 10)).toBe(10);
    expect(weightedAverageCost(undefined, undefined, 3, 20)).toBe(20);
  });
  it("computes weighted average with existing stock at a known cost", () => {
    // 5 units @ $10 + 5 units @ $15 = 10 units @ $12.5
    expect(weightedAverageCost(10, 5, 5, 15)).toBe(12.5);
  });
  it("treats existing stock contribution as 0 when qty is 0 or negative", () => {
    expect(weightedAverageCost(10, 0, 5, 15)).toBe(15);
    expect(weightedAverageCost(10, -2, 5, 15)).toBe(15);
  });
  it("returns new unit cost when existing cost is undefined", () => {
    expect(weightedAverageCost(undefined, 5, 5, 15)).toBe(15);
  });
});

describe("applyPurchaseLines", () => {
  const baseProduct = (o: Partial<Product> = {}): Product =>
    ({
      id: "p1",
      storeId: "s1",
      name: "Anillo",
      category: "jewelry",
      isPublic: true,
      ...o,
    }) as Product;

  it("updates quantityOnHand and cost for each matching product", () => {
    const products = [baseProduct({ id: "a", quantityOnHand: 5, cost: 10 })];
    const lines: PurchaseLine[] = [
      { productId: "a", name: "Anillo", quantity: 5, unitCost: 15 },
    ];
    const result = applyPurchaseLines(products, lines);
    expect(result.get("a")).toEqual({ quantityOnHand: 10, cost: 12.5 });
  });
  it("handles multiple lines for different products", () => {
    const products = [
      baseProduct({ id: "a", quantityOnHand: 2, cost: 10 }),
      baseProduct({ id: "b", quantityOnHand: 0, cost: undefined }),
    ];
    const lines: PurchaseLine[] = [
      { productId: "a", name: "A", quantity: 3, unitCost: 20 },
      { productId: "b", name: "B", quantity: 4, unitCost: 7 },
    ];
    const result = applyPurchaseLines(products, lines);
    expect(result.get("a")).toEqual({ quantityOnHand: 5, cost: 16 });
    expect(result.get("b")).toEqual({ quantityOnHand: 4, cost: 7 });
  });
  it("ignores lines whose product is not in the array", () => {
    const products = [baseProduct({ id: "a", quantityOnHand: 1, cost: 5 })];
    const lines: PurchaseLine[] = [
      { productId: "missing", name: "X", quantity: 10, unitCost: 3 },
    ];
    const result = applyPurchaseLines(products, lines);
    expect(result.has("missing")).toBe(false);
  });
  it("accumulates when the same product appears in two lines", () => {
    const products = [baseProduct({ id: "a", quantityOnHand: 0, cost: undefined })];
    const lines: PurchaseLine[] = [
      { productId: "a", name: "A", quantity: 2, unitCost: 10 },
      { productId: "a", name: "A", quantity: 3, unitCost: 20 },
    ];
    const result = applyPurchaseLines(products, lines);
    // Line 1: 0 -> 2@10 = 2 @ $10. Line 2: (2*10 + 3*20)/5 = 80/5 = 16, qty 5.
    expect(result.get("a")).toEqual({ quantityOnHand: 5, cost: 16 });
  });
});

describe("committedForProduct", () => {
  const order = (o: Partial<Order> = {}): Order =>
    ({
      id: "o1",
      storeId: "s1",
      customerId: "c1",
      productName: "X",
      quantity: 1,
      price: 10,
      deposit: 0,
      status: "asked",
      createdAt: "",
      updatedAt: "",
      ...o,
    }) as Order;

  it("sums quantities of open orders for a product", () => {
    const orders = [
      order({ id: "a", productId: "p1", quantity: 3, status: "confirmed" }),
      order({ id: "b", productId: "p1", quantity: 2, status: "asked" }),
      order({ id: "c", productId: "p1", quantity: 5, status: "delivered" }),
      order({ id: "d", productId: "p2", quantity: 9, status: "asked" }),
    ];
    expect(committedForProduct(orders, "s1", "p1")).toBe(5); // 3+2, not delivered
  });
  it("returns 0 when no open orders reference the product", () => {
    expect(committedForProduct([], "s1", "p1")).toBe(0);
  });
  it("ignores terminal statuses (delivered, paid)", () => {
    const orders = [
      order({ productId: "p1", quantity: 4, status: "paid" }),
      order({ productId: "p1", quantity: 1, status: "delivered" }),
    ];
    expect(committedForProduct(orders, "s1", "p1")).toBe(0);
  });
  it("does not leak across stores", () => {
    const orders = [order({ storeId: "s2", productId: "p1", quantity: 7, status: "asked" })];
    expect(committedForProduct(orders, "s1", "p1")).toBe(0);
  });
  it("counts a plan WITHOUT abonos as committed — creation reserves (R8, Codex repro)", () => {
    // 10 on hand, plan order for 2, no money: the shelf deducted 2 at
    // creation, so Disponible 8 / Comprometido 2 / Físico 10.
    const plan: Order = {
      id: "plan", storeId: "s1", customerId: "c1", deposit: 0,
      items: [{ lineId: "l1", productId: "p1", productName: "X", quantity: 2, unitPrice: 10, subtotal: 20 }],
      orderStatus: "asked", paymentStatus: "unpaid", createdAt: "", updatedAt: "",
      installments: { count: 3, frequency: "monthly", firstDueDate: "2026-11-15", agreedAt: "", agreedBy: "u1" },
    };
    expect(committedForProduct([plan], "s1", "p1")).toBe(2);
  });
  it("keeps counting money-backed pieces after cancellation; delivered leaves the count", () => {
    const backed = (orderStatus: Order["orderStatus"]): Order => ({
      id: "backed", storeId: "s1", customerId: "c1", deposit: 0,
      items: [{ lineId: "l1", productId: "p1", productName: "X", quantity: 2, unitPrice: 10, subtotal: 20 }],
      orderStatus, paymentStatus: "unpaid", createdAt: "", updatedAt: "",
      installments: { count: 2, frequency: "monthly", firstDueDate: "2026-11-15", agreedAt: "", agreedBy: "u1" },
      installmentsReservedAt: "2026-11-02T10:00:00.000Z",
    });
    expect(committedForProduct([backed("cancelled")], "s1", "p1")).toBe(2); // dinero las sostiene
    expect(committedForProduct([backed("delivered")], "s1", "p1")).toBe(0); // ya consumidas
  });
});

describe("committedBreakdownForProduct (#463)", () => {
  const line = (overrides: Partial<OrderItem> = {}): OrderItem =>
    ({ lineId: "l", productId: "p1", productName: "Pieza", quantity: 1, unitPrice: 100, subtotal: 100, ...overrides }) as OrderItem;
  const order = (o: Partial<Order> = {}): Order =>
    ({
      id: "ord-abc123", storeId: "s1", customerId: "c1", deposit: 0,
      items: [line()], orderStatus: "confirmed", paymentStatus: "unpaid",
      createdAt: "2026-11-01T10:00:00Z", updatedAt: "2026-11-01T10:00:00Z", ...o,
    }) as Order;

  it("desglosa un renglón por pedido con referencia y clienta; el total coincide con Comprometido", () => {
    const orders = [
      order({ id: "ord-aaa111", customerId: "lucia", items: [line({ quantity: 3 })] }),
      order({ id: "ord-bbb222", customerId: "maria", items: [line({ quantity: 1 })] }),
    ];
    const breakdown = committedBreakdownForProduct(orders, "s1", "p1");
    expect(breakdown.total).toBe(4);
    expect(breakdown.rows).toHaveLength(2);
    expect(breakdown.rows[0]).toMatchObject({ orderId: "ord-aaa111", reference: "AAA111", customerId: "lucia", cancelled: false, total: 3 });
    expect(breakdown.rows[1]).toMatchObject({ orderId: "ord-bbb222", reference: "BBB222", total: 1 });
    // Same single derivation feeds the card figure (AC: nunca divergen).
    expect(committedForProduct(orders, "s1", "p1")).toBe(breakdown.total);
  });

  it("resta la entrega parcial por dimensión — el ejemplo de la issue: A·2 y B·1 con Comprometido 3", () => {
    const orders = [
      order({
        id: "ord-aaa111", items: [line({ quantity: 3 })],
        deliveries: [{ id: "d1", at: "", by: "", lines: [{ productId: "p1", quantity: 1 }] } as never],
      }),
      order({ id: "ord-bbb222", items: [line({ quantity: 1 })] }),
    ];
    const breakdown = committedBreakdownForProduct(orders, "s1", "p1");
    expect(breakdown.rows[0].total).toBe(2);
    expect(breakdown.rows[1].total).toBe(1);
    expect(breakdown.total).toBe(3);
    expect(committedForProduct(orders, "s1", "p1")).toBe(3);
  });

  it("unifica renglones del mismo producto en un pedido y conserva el desglose por color", () => {
    const orders = [
      order({
        items: [
          line({ variantId: "v-rojo", variantColor: "Rojo", quantity: 2 }),
          line({ variantId: "v-rojo", variantColor: "Rojo", quantity: 1 }),
          line({ variantId: "v-azul", variantColor: "Azul", quantity: 1 }),
          line({ productId: "p2", quantity: 5 }),
        ],
      }),
    ];
    const breakdown = committedBreakdownForProduct(orders, "s1", "p1");
    expect(breakdown.total).toBe(4);
    expect(breakdown.rows).toHaveLength(1);
    expect(breakdown.rows[0].lines).toEqual([
      { variantId: "v-rojo", variantColor: "Rojo", quantity: 3 },
      { variantId: "v-azul", variantColor: "Azul", quantity: 1 },
    ]);
  });

  it("la entrega parcial descuenta del color correcto, no de otro color", () => {
    const orders = [
      order({
        items: [
          line({ variantId: "v-rojo", variantColor: "Rojo", quantity: 2 }),
          line({ variantId: "v-azul", variantColor: "Azul", quantity: 2 }),
        ],
        deliveries: [{ id: "d1", at: "", by: "", lines: [{ productId: "p1", variantId: "v-rojo", quantity: 1 }] } as never],
      }),
    ];
    const breakdown = committedBreakdownForProduct(orders, "s1", "p1");
    expect(breakdown.total).toBe(3);
    expect(breakdown.rows[0].lines).toEqual([
      { variantId: "v-rojo", variantColor: "Rojo", quantity: 1 },
      { variantId: "v-azul", variantColor: "Azul", quantity: 2 },
    ]);
  });

  it("una cancelación que liberó las piezas sale del desglose; la respaldada por dinero queda marcada", () => {
    const freed = order({ id: "ord-ccc333", orderStatus: "cancelled", items: [line({ quantity: 2 })] });
    const backed = order({
      id: "ord-ddd444", orderStatus: "cancelled", items: [line({ quantity: 2 })],
      installments: { count: 2, frequency: "monthly", firstDueDate: "2026-11-15", agreedAt: "", agreedBy: "u" },
      installmentsReservedAt: "2026-11-02T10:00:00.000Z",
    });
    const breakdown = committedBreakdownForProduct([freed, backed], "s1", "p1");
    expect(breakdown.rows).toHaveLength(1);
    expect(breakdown.rows[0]).toMatchObject({ orderId: "ord-ddd444", cancelled: true, total: 2 });
    expect(breakdown.total).toBe(2);
  });

  it("no asocia por nombre ni cruza tiendas; un renglón sin productId no suma (#421)", () => {
    const ghost = order({ items: [line({ productId: undefined, productName: "Pieza", quantity: 4 })] });
    const foreign = order({ storeId: "s2", items: [line({ quantity: 6 })] });
    const breakdown = committedBreakdownForProduct([ghost, foreign], "s1", "p1");
    expect(breakdown.total).toBe(0);
    expect(breakdown.rows).toHaveLength(0);
  });

  it("cero comprometidas → total 0 sin filas; sin eventos de entrega el renglón completo cuenta", () => {
    expect(committedBreakdownForProduct([], "s1", "p1").total).toBe(0);
    const legacy = order({ items: [line({ quantity: 7 })] }); // sin deliveries
    expect(committedBreakdownForProduct([legacy], "s1", "p1").rows[0].total).toBe(7);
  });
});

describe("multi-product order reservations", () => {
  const item = (productId: string, quantity: number) => ({ productId, productName: productId, quantity, unitPrice: 10, subtotal: quantity * 10 });
  const order = (orderStatus: Order["orderStatus"], items = [item("p1", 2)]): Order => ({
    id: "o1", storeId: "s1", customerId: "c1", items, deposit: 0,
    orderStatus, paymentStatus: "unpaid", createdAt: "", updatedAt: "",
  });

  it("aggregates reserve and release deltas per product", () => {
    expect(reservationDeltas([item("p1", 2), item("p2", 1)], [item("p1", 5), item("p3", 4)])).toEqual(new Map([["p1", -3], ["p2", 1], ["p3", -4]]));
  });

  it("releases on cancellation but keeps stock consumed on delivery", () => {
    const open = order("preparing");
    expect(reservationDeltasForOrderChange(open, order("cancelled"))).toEqual(new Map([["p1", 2]]));
    expect(reservationDeltasForOrderChange(open, order("delivered"))).toEqual(new Map());
    expect(reservationDeltasForOrderChange(open, order("delivered", [item("p1", 3)]))).toEqual(new Map([["p1", -1]]));
  });

  it("never double-consumes on the delivered→cancelled→delivered cycle", () => {
    // Contribution model: open and delivered both hold stock, cancelled holds
    // none. Cancelling a delivered sale returns the goods; re-delivering takes
    // them again — the cycle nets to a single consumption.
    const open = order("preparing");
    const delivered = order("delivered");
    const cancelled = order("cancelled");
    expect(reservationDeltasForOrderChange(delivered, cancelled)).toEqual(new Map([["p1", 2]]));
    expect(reservationDeltasForOrderChange(cancelled, delivered)).toEqual(new Map([["p1", -2]]));
    expect(reservationDeltasForOrderChange(delivered, order("preparing"))).toEqual(new Map());
    // Full cycle from creation nets exactly one reservation/consumption.
    const cycle = [
      reservationDeltasForOrderChange(undefined, open),
      reservationDeltasForOrderChange(open, delivered),
      reservationDeltasForOrderChange(delivered, cancelled),
      reservationDeltasForOrderChange(cancelled, delivered),
    ];
    const net = [...cycle.flatMap((m) => [...m]).reduce((map, [id, delta]) => map.set(id, (map.get(id) ?? 0) + delta), new Map<string, number>())];
    expect(net).toEqual([["p1", -2]]);
  });
});

describe("stockAlertLevel", () => {
  const tracked = (quantityOnHand: number | undefined, lowStockAt?: number): Product =>
    ({ quantityOnHand, lowStockAt }) as Product;

  it("flags stock at or below the explicit per-product threshold as low", () => {
    expect(stockAlertLevel(tracked(5, 5))).toBe("low");
    expect(stockAlertLevel(tracked(2, 5))).toBe("low");
  });

  it("does not alert when stock is above the explicit threshold", () => {
    expect(stockAlertLevel(tracked(6, 5))).toBeNull();
  });

  it("falls back to the default threshold when the product has none saved", () => {
    expect(stockAlertLevel(tracked(DEFAULT_LOW_STOCK_AT))).toBe("low");
    expect(stockAlertLevel(tracked(DEFAULT_LOW_STOCK_AT + 1))).toBeNull();
    expect(stockAlertLevel(tracked(undefined, 5))).toBeNull(); // no tracking, no alert
  });

  it("flags zero and negative stock as out even without a threshold", () => {
    expect(stockAlertLevel(tracked(0))).toBe("out");
    expect(stockAlertLevel(tracked(-2))).toBe("out");
    expect(stockAlertLevel(tracked(0, 100))).toBe("out");
  });

  it("ignores non-finite legacy thresholds (never NaN into the alert)", () => {
    expect(effectiveLowStockAt({ lowStockAt: Number.NaN })).toBe(DEFAULT_LOW_STOCK_AT);
    expect(stockAlertLevel(tracked(1, Number.NaN))).toBe("low");
  });

  it("renders clear Spanish text per level", () => {
    expect(stockAlertText({ quantityOnHand: 0 })).toBe("Agotado");
    expect(stockAlertText({ quantityOnHand: -2 })).toBe("Faltan 2");
    expect(stockAlertText({ quantityOnHand: 2 })).toBe("Quedan 2");
  });

  // #365: #124 moved a color design's shelf to variants[].quantityOnHand and
  // the editor erases the design-level field — the alert must read the SAME
  // aggregate the card shows (totalStock), or the design goes blind: no
  // "Agotado"/"Faltan N", absent from "Por surtir".
  describe("color designs read the variant aggregate (#365)", () => {
    const design = (
      quantities: Array<number | undefined>,
      lowStockAt?: number,
      designQuantityOnHand?: number
    ): Product =>
      ({
        quantityOnHand: designQuantityOnHand,
        lowStockAt,
        variants: quantities.map((quantityOnHand, i) => ({
          id: `v${i}`,
          color: `Color ${i}`,
          quantityOnHand,
        })),
      }) as Product;

    it("flags all-zero colors as Agotado and a negative aggregate as Faltan N", () => {
      expect(stockAlertLevel(design([0, 0, 0]))).toBe("out");
      expect(stockAlertText(design([0, 0, 0]))).toBe("Agotado");
      // One oversold color (−5) plus a positive one (+3): aggregate −2.
      expect(stockAlertLevel(design([-5, 3]))).toBe("out");
      expect(stockAlertText(design([-5, 3]))).toBe("Faltan 2");
    });

    it("flags a low aggregate (Quedan N) and passes healthy aggregates", () => {
      expect(stockAlertLevel(design([2, 1]))).toBe("low");
      expect(stockAlertText(design([2, 1]))).toBe("Quedan 3");
      expect(stockAlertLevel(design([10, 4]))).toBeNull();
      // Explicit threshold keeps applying to the aggregate (boundary: equal).
      expect(stockAlertLevel(design([4, 6], 10))).toBe("low");
      expect(stockAlertLevel(design([6, 6], 10))).toBeNull();
    });

    it("treats a design with NO tracked color as sin dato (never as 0)", () => {
      expect(stockAlertLevel(design([undefined, undefined]))).toBeNull();
      expect(stockAlertLevel(design([]))).toBeNull();
    });

    it("ignores a stale design-level quantityOnHand when colors carry the shelf (#124)", () => {
      // The editor erases the design field, but a legacy number must never
      // mask an exhausted color design (nor fake health).
      expect(stockAlertLevel(design([0], undefined, 99))).toBe("out");
      expect(stockAlertLevel(design([10], undefined, 0))).toBeNull();
    });
  });
});

describe("installment-order stock holding (#165)", () => {
  const item = (productId: string, quantity: number) => ({ productId, productName: productId, quantity, unitPrice: 10, subtotal: quantity * 10 });
  const plan = { count: 3, frequency: "monthly" as const, firstDueDate: "2026-11-15", agreedAt: "", agreedBy: "u1" };
  const planOrder = (o: Partial<Order> = {}): Order => ({
    id: "o1", storeId: "s1", customerId: "c1", items: [item("p1", 2)], deposit: 0,
    orderStatus: "confirmed", paymentStatus: "unpaid", createdAt: "", updatedAt: "",
    installments: plan,
    ...o,
  });

  it("a plan order reserves AT CREATION like an ordinary one (PO 2026-11-03 R8)", () => {
    expect(reservationDeltasForOrderChange(undefined, planOrder())).toEqual(new Map([["p1", -2]]));
    // Open-status churn moves nothing while held.
    expect(reservationDeltasForOrderChange(planOrder(), planOrder({ orderStatus: "ready" }))).toEqual(new Map());
    // Item edits move only the difference.
    expect(reservationDeltasForOrderChange(planOrder(), planOrder({ items: [item("p1", 5)] }))).toEqual(new Map([["p1", -3]]));
    // Cancelling a plan order WITHOUT received money releases the pieces.
    expect(reservationDeltasForOrderChange(planOrder(), { ...planOrder(), orderStatus: "cancelled" })).toEqual(new Map([["p1", 2]]));
  });

  it("money-backed pieces stay held — even on cancellation (witness or accumulator)", () => {
    const reserved = planOrder({ installmentsReservedAt: "2026-11-02T10:00:00.000Z" });
    // Cancelling must not release stock by inference: money was received.
    expect(reservationDeltasForOrderChange(reserved, { ...reserved, orderStatus: "cancelled" })).toEqual(new Map());
    expect(reservationDeltasForOrderChange(reserved, { ...reserved, orderStatus: "delivered" })).toEqual(new Map());
    // Item changes while held still apply the difference.
    expect(reservationDeltasForOrderChange(reserved, planOrder({ installmentsReservedAt: "2026-11-02T10:00:00.000Z", items: [item("p1", 3)] }))).toEqual(new Map([["p1", -1]]));
    // Money in the accumulator holds the pieces even without the witness.
    const paid = planOrder({ paymentsReceivedCents: 10000 });
    expect(reservationDeltasForOrderChange(paid, { ...paid, orderStatus: "cancelled" })).toEqual(new Map());
  });

  it("converting an ordinary open order to a plan keeps holding the pieces (R8)", () => {
    const ordinary = { ...planOrder(), installments: undefined } as Order;
    expect(reservationDeltasForOrderChange(ordinary, planOrder())).toEqual(new Map());
  });
});

describe("installment reservation visibility and identity (#171 C3)", () => {
  const plan = { count: 2, frequency: "monthly" as const, firstDueDate: "2026-11-15", agreedAt: "2026-11-01", agreedBy: "u1" };
  const make = (overrides: Partial<Order> = {}): Order => ({
    id: "reserved", storeId: "s1", customerId: "c1", deposit: 0,
    items: [{ lineId: "line", productId: "p1", productName: "Caja", quantity: 2, unitPrice: 50, subtotal: 100 }],
    orderStatus: "asked", paymentStatus: "unpaid", createdAt: "", updatedAt: "",
    installments: plan, ...overrides,
  });
  it("commits stock from creation — R8 reserves early (Codex repro)", () => {
    expect(committedForProduct([make()], "s1", "p1")).toBe(2);
  });
  it("shows retained cancelled reservations but excludes delivered and foreign orders", () => {
    const reserved = { installmentsReservedAt: "2026-11-02" };
    expect(committedForProduct([
      make({ ...reserved, orderStatus: "cancelled" }),
      make({ ...reserved, id: "delivered", orderStatus: "delivered" }),
      make({ ...reserved, id: "foreign", storeId: "s2" }),
    ], "s1", "p1")).toBe(2);
  });
  it("removing the plan keeps the reservation's identity and quantity", () => {
    const previous = make({ installmentsReservedAt: "2026-11-02", orderStatus: "cancelled" });
    const next = { ...previous, installments: undefined };
    expect(reservationDeltasForOrderChange(previous, next).size).toBe(0);
    expect(committedForProduct([next], "s1", "p1")).toBe(2);
  });
});

// #309 — canonical shortage derivation: same source for card badge, editor
// and category review; variant-aware by the exact dimension each line moves.
describe("shortageByDimension / attributeShortageToLines (#309)", () => {
  const product = (id: string, quantityOnHand?: number, variants?: { id: string; quantityOnHand?: number }[]) =>
    ({ id, ...(typeof quantityOnHand === "number" ? { quantityOnHand } : {}), ...(variants ? { variants } : {}) }) as never;

  it("marca el negativo de la dimensión exacta: variante, no diseño ni su hermana", () => {
    const products = [product("p1", undefined, [
      { id: "v_dorado", quantityOnHand: -2 },
      { id: "v_plateado", quantityOnHand: 3 },
    ])];
    const dims = shortageByDimension(
      [{ productId: "p1", variantId: "v_dorado" }, { productId: "p1", variantId: "v_plateado" }],
      products
    );
    expect(dims.size).toBe(1);
    expect(dims.get("p1:v_dorado")?.missing).toBe(2);
  });

  it("sin variante usa el stock del producto; positivo no genera falta", () => {
    const dims = shortageByDimension([{ productId: "p1" }], [product("p1", -3)]);
    expect(dims.get("p1")?.missing).toBe(3);
    expect(shortageByDimension([{ productId: "p2" }], [product("p2", 0)]).size).toBe(0);
  });

  it("la primera línea con piezas reclama el total de la dimensión (déficit compartido entre pedidos)", () => {
    const products = [product("p1", -5)];
    const perLine = attributeShortageToLines(
      [
        { key: "l1", productId: "p1", quantity: 3 },
        { key: "l2", productId: "p1", quantity: 3 },
      ],
      products
    );
    expect(perLine.get("l1")).toBe(5);
    expect(perLine.has("l2")).toBe(false);
    expect([...perLine.values()].reduce((a, b) => a + b, 0)).toBe(5);
  });

  it("Q<M: la insignia de la línea muestra el total del estante aunque su cantidad sea menor (como la tarjeta)", () => {
    const perLine = attributeShortageToLines([{ key: "l1", productId: "p1", quantity: 2 }], [product("p1", -5)]);
    expect(perLine.get("l1")).toBe(5);
  });

  it("una línea sin piezas no reclama la dimensión", () => {
    const perLine = attributeShortageToLines(
      [
        { key: "l0", productId: "p1", quantity: 0 },
        { key: "l1", productId: "p1", quantity: 1 },
      ],
      [product("p1", -5)]
    );
    expect(perLine.has("l0")).toBe(false);
    expect(perLine.get("l1")).toBe(5);
  });

  it("línea sin producto o con producto desaparecido no produce falta", () => {
    expect(attributeShortageToLines([{ key: "l1", quantity: 4 }], []).size).toBe(0);
    expect(attributeShortageToLines([{ key: "l1", productId: "gone", quantity: 4 }], []).size).toBe(0);
  });
});

// #325 — LIVE projection for the draft in progress: same canonical dimension
// math, but the order's own saved holds return to the shelf first, so the
// editor shows the faltante while capturing — and the card badge (negative
// stock after Guardar) shows the same number.
describe("projectedShortageByDimension / attributeProjectedShortageToLines (#325)", () => {
  const product = (id: string, quantityOnHand?: number, variants?: { id: string; quantityOnHand?: number }[]) =>
    ({ id, ...(typeof quantityOnHand === "number" ? { quantityOnHand } : {}), ...(variants ? { variants } : {}) }) as never;
  const savedOrder = (quantity: number, productId = "p1"): Order =>
    ({ id: "o1", storeId: "s1", items: [{ productName: "X", productId, quantity, unitPrice: 100, subtotal: 100 * quantity }], orderStatus: "confirmed", createdAt: "2026-11-01", updatedAt: "2026-11-01" }) as Order;

  it("aparece en vivo al subir la línea por encima de la existencia, sin guardar", () => {
    const dims = projectedShortageByDimension([{ key: "l1", productId: "p1", quantity: 5 }], undefined, true, [product("p1", 3)]);
    expect(dims.get("p1")?.missing).toBe(2);
    expect(attributeProjectedShortageToLines([{ key: "l1", productId: "p1", quantity: 5 }], undefined, true, [product("p1", 3)]).get("l1")).toBe(2);
  });

  it("editar un pedido: sus propias piezas reservadas vuelven al estante antes de proyectar", () => {
    // Physical 3, this order already holds 2 → quantityOnHand 1. Draft raises to 5.
    const perLine = attributeProjectedShortageToLines(
      [{ key: "l1", productId: "p1", quantity: 5 }],
      savedOrder(2),
      true,
      [product("p1", 1)]
    );
    expect(perLine.get("l1")).toBe(2); // 5 − (1 + 2)
  });

  it("bajar la cantidad limpia el faltante en vivo (el guardado lo confirma)", () => {
    // Physical 3, saved holds 5 → quantityOnHand −2. Draft lowers to 3.
    const perLine = attributeProjectedShortageToLines(
      [{ key: "l1", productId: "p1", quantity: 3 }],
      savedOrder(5),
      true,
      [product("p1", -2)]
    );
    expect(perLine.size).toBe(0); // 3 − (−2 + 5) = 0
  });

  it("coincide con la insignia de la tarjeta tras guardar (misma matemática de reservación REAL)", () => {
    const draft = [{ key: "l1", productId: "p1", quantity: 5 }];
    const projected = attributeProjectedShortageToLines(draft, undefined, true, [product("p1", 3)]).get("l1");
    // Guardar aplica el delta de reservación REAL sobre el estante: 3 − 5.
    const savedOrder = { id: "o", storeId: "s", items: [{ productId: "p1", productName: "X", quantity: 5, unitPrice: 1, subtotal: 5 }], orderStatus: "asked", deposit: 0 } as Order;
    const deltas = reservationDeltasForOrderChange(undefined, savedOrder);
    expect(deltas.get("p1")).toBe(-5); // la reservación REAL resta las piezas
    const afterSave = shortageByDimension(draft, [product("p1", 3 + (deltas.get("p1") ?? 0))]).get("p1")?.missing;
    expect(projected).toBe(2);
    expect(afterSave).toBe(projected);
  });

  it("un borrador que NO retendrá piezas (cancelación en curso) no proyecta faltante (P2 revisión)", () => {
    // ANY saved state projects to zero when the draft will not hold — the
    // pieces return to the shelf and the draft takes nothing.
    const openOrder = { id: "o1", storeId: "s1", items: [{ productId: "p1", productName: "X", quantity: 2, unitPrice: 1, subtotal: 2 }], orderStatus: "asked", deposit: 0 } as Order;
    expect(attributeProjectedShortageToLines([{ key: "l1", productId: "p1", quantity: 5 }], openOrder, false, [product("p1", 3)]).size).toBe(0);
    expect(attributeProjectedShortageToLines([{ key: "l1", productId: "p1", quantity: 5 }], undefined, false, [product("p1", 3)]).size).toBe(0);
    // P2 re-review: a shelf ALREADY negative from other orders still reads as
    // faltante on a non-holding draft — the card shows it regardless of status.
    expect(attributeProjectedShortageToLines([{ key: "l1", productId: "p1", quantity: 5 }], undefined, false, [product("p1", -2)]).get("l1")).toBe(2);
    // Holding draft on the same shelf: the take adds its own deficit (2 − (−5+2)).
    expect(attributeProjectedShortageToLines([{ key: "l1", productId: "p1", quantity: 2 }], openOrder, true, [product("p1", -5)]).get("l1")).toBe(5);
    // Live transition in the editor: cancelling that same draft (still holding
    // 2 on the saved doc) must read Faltan 3 — what the card shows post-save.
    expect(attributeProjectedShortageToLines([{ key: "l1", productId: "p1", quantity: 2 }], openOrder, false, [product("p1", -5)]).get("l1")).toBe(3);
  });

  it("color sin existencia capturada estima desde 0 — igual que el guardado (P2 revisión)", () => {
    // applyVariantDelta bases an untracked color at 0, so the shelf ends at
    // −N and the card shows Faltan N; the live estimate must match.
    const products = [product("p1", undefined, [{ id: "v_dorado" }])];
    const perLine = attributeProjectedShortageToLines([{ key: "l1", productId: "p1", variantId: "v_dorado", quantity: 3 }], undefined, true, products);
    expect(perLine.get("l1")).toBe(3);
    // …mientras que un DISEÑO sin rastreo sigue sin estimar (el guardado lo omite).
    expect(attributeProjectedShortageToLines([{ key: "l2", productId: "p9", quantity: 3 }], undefined, true, [product("p9")]).size).toBe(0);
  });

  it("proyecta sobre la dimensión exacta de la variante, sin tocar a su hermana", () => {
    const products = [product("p1", undefined, [
      { id: "v_dorado", quantityOnHand: 2 },
      { id: "v_plateado", quantityOnHand: 5 },
    ])];
    const perLine = attributeProjectedShortageToLines(
      [
        { key: "l1", productId: "p1", variantId: "v_dorado", quantity: 3 },
        { key: "l2", productId: "p1", variantId: "v_plateado", quantity: 1 },
      ],
      undefined,
      true,
      products
    );
    expect(perLine.get("l1")).toBe(1);
    expect(perLine.has("l2")).toBe(false);
  });

  it("producto sin inventario rastreado no produce estimado", () => {
    expect(projectedShortageByDimension([{ key: "l1", productId: "p1", quantity: 5 }], undefined, true, [product("p1")]).size).toBe(0);
  });

  it("déficit compartido: la línea del draft reclama el total del estante (como la tarjeta)", () => {
    // Another order oversold p1 by 2 (stock −2); this draft adds 1 more piece.
    const perLine = attributeProjectedShortageToLines([{ key: "l1", productId: "p1", quantity: 1 }], undefined, true, [product("p1", -2)]);
    expect(perLine.get("l1")).toBe(3);
  });
});

// #461 corte 3: per-combination committed — lines carrying variantSizeId
// break down by their exact combination and partial deliveries discount
// THEIR size, never a sibling's.
describe("committedBreakdownForProduct por combinación (#461)", () => {
  const line = (overrides: Partial<OrderItem> = {}): OrderItem =>
    ({ lineId: "l", productId: "p1", productName: "Pieza", quantity: 1, unitPrice: 100, subtotal: 100, variantId: "v_gold", variantColor: "Dorado", ...overrides }) as OrderItem;
  const order = (o: Partial<Order> = {}): Order =>
    ({
      id: "ord-aaa111", storeId: "s1", customerId: "c1", deposit: 0,
      items: [line()], orderStatus: "confirmed", paymentStatus: "unpaid",
      createdAt: "2026-11-01T10:00:00Z", updatedAt: "2026-11-01T10:00:00Z", ...o,
    }) as Order;

  it("líneas con talla desglosan el comprometido por combinación exacta", () => {
    const orders = [order({
      items: [
        line({ variantSizeId: "s6", variantSize: "6", quantity: 3 }),
        line({ variantSizeId: "s5", variantSize: "5", quantity: 2 }),
        line({ variantId: "v_silver", variantColor: "Plateado", quantity: 1 }),
      ],
    })];
    const breakdown = committedBreakdownForProduct(orders, "s1", "p1");
    expect(breakdown.total).toBe(6);
    const lines = breakdown.rows[0].lines;
    expect(lines).toHaveLength(3);
    const s6 = lines.find((l) => l.variantSizeId === "s6");
    const s5 = lines.find((l) => l.variantSizeId === "s5");
    const silver = lines.find((l) => l.variantId === "v_silver");
    expect(s6).toMatchObject({ variantId: "v_gold", variantSizeId: "s6", variantSize: "6", quantity: 3 });
    expect(s5).toMatchObject({ quantity: 2 });
    expect(silver?.variantSizeId).toBeUndefined();
  });

  it("la entrega parcial descuenta SU combinación: 1 entregada de la 6 deja 6·2 y 5·2 intactas", () => {
    const orders = [order({
      items: [line({ variantSizeId: "s6", variantSize: "6", quantity: 3 }), line({ variantSizeId: "s5", variantSize: "5", quantity: 2 })],
      deliveries: [{ id: "d1", at: "", by: "", lines: [{ productId: "p1", variantId: "v_gold", variantSizeId: "s6", quantity: 1 }] } as never],
    })];
    const breakdown = committedBreakdownForProduct(orders, "s1", "p1");
    const lines = breakdown.rows[0].lines;
    expect(lines.find((l) => l.variantSizeId === "s6")?.quantity).toBe(2);
    expect(lines.find((l) => l.variantSizeId === "s5")?.quantity).toBe(2);
    expect(breakdown.total).toBe(4);
  });

  it("stockDimensionKey distingue la talla: la misma línea con y sin talla son dimensiones distintas", () => {
    expect(stockDimensionKey("p1", "v_gold", "s6")).toBe("p1:v_gold:s6");
    expect(stockDimensionKey("p1", "v_gold")).toBe("p1:v_gold");
    expect(stockDimensionKey("p1")).toBe("p1");
  });
});

// #461 (dictamen QA 23-nov): la proyección de faltantes lee el estante de la
// COMBINACIÓN — nunca el campo del color, que con tallas está derivado.
describe("faltantes por combinación (#461)", () => {
  const design = (): Product =>
    ({
      id: "p1", storeId: "s1", name: "Anillo Sol", category: "jewelry", isPublic: true,
      variants: [
        {
          id: "v_gold", color: "Dorado", createdAt: "", updatedAt: "",
          sizes: [
            { id: "d6", size: "6", quantityOnHand: 1, cost: 180, createdAt: "", updatedAt: "" },
            { id: "d5", size: "5", quantityOnHand: 4, cost: 180, createdAt: "", updatedAt: "" },
          ],
        },
      ],
      createdAt: "", updatedAt: "",
    }) as Product;
  const draft = (variantSizeId: string, quantity: number, key = `l-${variantSizeId}`) => ({ key, productId: "p1", variantId: "v_gold", variantSizeId, quantity });

  it("la talla 6 con 1 pieza proyecta falta al pedir 3; la talla 5 no se toca", () => {
    const shortages = projectedShortageByDimension([draft("d6", 3)], undefined, true, [design()]);
    expect([...shortages.values()]).toEqual([
      { key: "p1:v_gold:d6", productId: "p1", variantId: "v_gold", variantSizeId: "d6", missing: 2 },
    ]);
    expect(projectedShortageByDimension([draft("d5", 4)], undefined, true, [design()]).size).toBe(0);
  });

  it("la insignia de faltante cae en la línea de SU talla (la atribución también conoce la talla)", () => {
    const perLine = attributeProjectedShortageToLines([draft("d5", 1, "l-5"), draft("d6", 3, "l-6")], undefined, true, [design()]);
    expect(perLine.get("l-6")).toBe(2);
    expect(perLine.get("l-5")).toBeUndefined();
  });

  it("combinación sin rastrear estima desde 0, igual que el guardado", () => {
    const product = design();
    product.variants![0].sizes![0].quantityOnHand = undefined;
    const shortages = projectedShortageByDimension([draft("d6", 2)], undefined, true, [product]);
    expect(shortages.get("p1:v_gold:d6")?.missing).toBe(2);
  });

  it("una línea vendida sin talla en un color que ya se vende por talla no proyecta: no tiene estante", () => {
    const legacy = { key: "l-legacy", productId: "p1", variantId: "v_gold", quantity: 99 };
    expect(projectedShortageByDimension([legacy], undefined, true, [design()]).size).toBe(0);
  });

  it("el guardado de un faltante también nombra la talla (la tarjeta puede mostrarla)", () => {
    const product = design();
    product.variants![0].sizes![0].quantityOnHand = -2;
    const shortages = shortageByDimension([{ productId: "p1", variantId: "v_gold", variantSizeId: "d6" }], [product]);
    expect(shortages.get("p1:v_gold:d6")).toEqual({ key: "p1:v_gold:d6", productId: "p1", variantId: "v_gold", variantSizeId: "d6", missing: 2 });
  });
});

// #461: líneas vendidas SIN talla cuyo color ahora se vende por talla. La
// reserva no tiene a qué estante volver sola: si la persona asigna la talla en
// el mismo cambio, las piezas van a ESA combinación; si no, quedan «sin talla»
// en el color (la ficha pide repartirlas). Tomar piezas sin talla se rechaza.
describe("colorLevelLineMoves (#461)", () => {
  const line = (overrides: Partial<OrderItem> = {}): OrderItem =>
    ({ lineId: "l1", productId: "p1", productName: "Anillo Sol", variantId: "v_gold", variantColor: "Dorado", quantity: 2, unitPrice: 400, subtotal: 800, ...overrides }) as OrderItem;
  const order = (o: Partial<Order> = {}): Order =>
    ({
      id: "ord-461", storeId: "s1", customerId: "c1", deposit: 0,
      items: [line()], orderStatus: "confirmed", paymentStatus: "unpaid",
      createdAt: "2026-11-01T10:00:00Z", updatedAt: "2026-11-01T10:00:00Z", ...o,
    }) as Order;

  it("cancelar sin asignar talla: toda la reserva queda sin talla (movimiento sin destino)", () => {
    const previous = order();
    const next = { ...previous, orderStatus: "cancelled" as const };
    expect(colorLevelLineMoves(previous, next, "p1", "v_gold")).toEqual([
      { lineId: "l1", productId: "p1", variantId: "v_gold", previousHeld: 2, nextHeld: 0 },
    ]);
  });

  it("asignar la talla en el mismo cambio nombra el destino exacto", () => {
    const previous = order();
    const next = order({ items: [line({ variantSizeId: "d6", variantSize: "6" })] });
    expect(colorLevelLineMoves(previous, next, "p1", "v_gold")).toEqual([
      { lineId: "l1", productId: "p1", variantId: "v_gold", previousHeld: 2, nextHeld: 2, nextSizeId: "d6" },
    ]);
    // Cancelar ya con talla elegida: las 2 piezas vuelven a la combinación, no al limbo.
    const cancelled = { ...next, orderStatus: "cancelled" as const };
    expect(colorLevelLineMoves(next, cancelled, "p1", "v_gold")).toEqual([]);
  });

  it("con entrega registrada SIN talla, asignar la talla se reporta como bloqueado: la evidencia dejaría de descontar la línea", () => {
    const previous = order({ items: [line({ quantity: 3 })], deliveries: [
      { id: "d1", orderId: "ord-461", storeId: "s1", deliveredAt: "2026-11-20", recordedAt: "2026-11-20T10:00:00Z", by: "fer", lines: [{ productId: "p1", variantId: "v_gold", quantity: 1 }] },
    ] });
    const next = order({
      items: [line({ quantity: 3, variantSizeId: "d6", variantSize: "6" })],
      orderStatus: "cancelled",
      deliveries: previous.deliveries,
    });
    expect(colorLevelLineMoves(previous, next, "p1", "v_gold")).toEqual([
      { lineId: "l1", productId: "p1", variantId: "v_gold", previousHeld: 3, nextHeld: 0, remapBlocked: true },
    ]);
  });

  it("líneas con talla o de otro color no entran", () => {
    const previous = order({ items: [line(), line({ lineId: "l2", variantSizeId: "d6", variantSize: "6" })] });
    const next = { ...previous, orderStatus: "cancelled" as const };
    expect(colorLevelLineMoves(previous, next, "p1", "v_gold")).toEqual([
      { lineId: "l1", productId: "p1", variantId: "v_gold", previousHeld: 2, nextHeld: 0 },
    ]);
  });
});

// #524: a converted order stops counting as committed — its pieces live in
// the point of sale.
describe("pedido convertido a punto de venta (#524)", () => {
  const line = (overrides: Partial<OrderItem> = {}): OrderItem =>
    ({ lineId: "l", productId: "p1", productName: "Pieza", quantity: 1, unitPrice: 100, subtotal: 100, ...overrides }) as OrderItem;
  const order = (o: Partial<Order> = {}): Order =>
    ({
      id: "ord-abc123", storeId: "s1", customerId: "c1", deposit: 0,
      items: [line()], orderStatus: "confirmed", paymentStatus: "unpaid",
      createdAt: "2026-11-01T10:00:00Z", updatedAt: "2026-11-01T10:00:00Z", ...o,
    }) as Order;

  it("deja de contar como comprometido: sus piezas viven en el punto", () => {
    const orders = [
      order({ id: "ord-aaa111", items: [line({ quantity: 3 })], convertedToPointId: "pt1" }),
      order({ id: "ord-bbb222", items: [line({ quantity: 1 })] }),
    ];
    const breakdown = committedBreakdownForProduct(orders, "s1", "p1");
    expect(breakdown.total).toBe(1);
    expect(breakdown.rows).toHaveLength(1);
    expect(committedForProduct(orders, "s1", "p1")).toBe(1);
  });
});
