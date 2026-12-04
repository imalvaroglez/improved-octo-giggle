import { describe, expect, it } from "vitest";
import type { Order } from "../types";
import {
  effectiveOrderStatus,
  legacyCollectDeposit,
  migrateOrder,
  migrateOrders,
  orderBucket,
  orderCountsTowardToPay,
  invalidOrderQuantityIndexes,
  orderReference,
  orderTotals,
  paymentStatusForOrder,
  tierWarning,
} from "./orders";

describe("invalidOrderQuantityIndexes (#714)", () => {
  it("rejects zero, empty, fractional, non-finite, and non-numeric item quantities", () => {
    const order = { items: [0, "", 1.5, Number.NaN, "2", 2].map((quantity) => ({ quantity })) };
    expect(invalidOrderQuantityIndexes(order)).toEqual([0, 1, 2, 3, 4]);
  });

  it("accepts only positive safe integer quantities", () => {
    expect(invalidOrderQuantityIndexes({ items: [{ quantity: 1 }, { quantity: Number.MAX_SAFE_INTEGER }] })).toEqual([]);
  });

  it("rejects malformed quantities on legacy single-product orders before migration", () => {
    for (const quantity of [0, "", 1.5, Number.NaN, "2"]) {
      expect(invalidOrderQuantityIndexes({ productName: "Anillo", quantity } as never)).toEqual([0]);
    }
    expect(invalidOrderQuantityIndexes({ productId: "p1", quantity: 2 } as never)).toEqual([]);
    expect(invalidOrderQuantityIndexes({ orderStatus: "asked" } as never)).toEqual([]);
  });
});

const base = (patch: Partial<Order> = {}): Order => ({
  id: "order_abc-123",
  storeId: "store_1",
  customerId: "customer_1",
  items: [{ productName: "Anillo", quantity: 2, unitPrice: 150, subtotal: 300 }],
  deposit: 100,
  orderStatus: "confirmed",
  paymentStatus: "partial",
  createdAt: "2026-01-01",
  updatedAt: "2026-01-01",
  schemaVersion: 2,
  ...patch,
});

describe("order domain helpers", () => {
  it("derives total, paid, balance and payment status from frozen snapshots", () => {
    const order = base({ items: [
      { productId: "p1", productName: "A", quantity: 2, unitPrice: 100, subtotal: 999 },
      { productId: "p2", productName: "B", quantity: 1, unitPrice: 250, subtotal: 1 },
    ], deposit: 450 });
    expect(orderTotals(order)).toEqual({ estimatedTotal: 450, paid: 450, balance: 0, appliedCredit: 0, availableCredit: 0, pieces: 3 });
    expect(paymentStatusForOrder(order)).toBe("paid");
  });

  it("#189: balance is net of applied credit; availableCredit discounts consumed surplus", () => {
    const items = [{ productId: "p1", productName: "A", quantity: 2, unitPrice: 100, subtotal: 200 }];
    const debtor = base({ items, paymentsReceivedCents: 5000, inheritedDepositMaterialized: true, creditAppliedCents: 1500 });
    // $200 total, $50 received, $15 credit applied -> owes $135, paid stays $50.
    expect(orderTotals(debtor)).toEqual({ estimatedTotal: 200, paid: 50, balance: 135, appliedCredit: 15, availableCredit: 0, pieces: 2 });
    const creditor = base({ items, paymentsReceivedCents: 21500, inheritedDepositMaterialized: true, creditConsumedCents: 1500 });
    // $200 total, $215 received -> $15 gross surplus, $15 already consumed elsewhere.
    expect(orderTotals(creditor)).toEqual({ estimatedTotal: 200, paid: 215, balance: 0, appliedCredit: 0, availableCredit: 0, pieces: 2 });
    const creditorFree = { ...creditor, creditConsumedCents: 500 };
    expect(orderTotals(creditorFree).availableCredit).toBe(10);
    // Credit beyond the debt never turns balance negative.
    expect(orderTotals({ ...debtor, creditAppliedCents: 99999 }).balance).toBe(0);
  });

  it("migrates a legacy order once and removes flat fields", () => {
    const legacy = {
      id: "order_old",
      storeId: "store_1",
      customerId: "customer_1",
      productId: "p1",
      productName: "A",
      quantity: 3,
      price: 80,
      cost: 40,
      priceTier: "wholesale",
      deposit: 100,
      status: "paid",
      createdAt: "2026-01-01",
      updatedAt: "2026-01-02",
    };
    const migrated = migrateOrder(legacy);
    expect(migrated.items).toEqual([{ lineId: "order_old_L0", productId: "p1", productName: "A", quantity: 3, priceTier: "t_wholesale", unitPrice: 80, subtotal: 240, cost: 40 }]);
    expect(migrated.orderStatus).toBe("delivered");
    // 'paid' raises deposit to the items total: no phantom balance (see the
    // dedicated test below for the v1 short-deposit case).
    expect(migrated.deposit).toBe(240);
    expect(migrated.paymentStatus).toBe("paid");
    expect((migrated as unknown as Record<string, unknown>).price).toBeUndefined();
    expect(migrateOrders([migrated])[0]).toBe(migrated);
  });

  it("migrates a legacy 'paid' order with no phantom balance (v1 never touched deposit)", () => {
    // v1 advanceOrder set status='paid' without raising deposit; the migration
    // must treat the sale as fully collected or prod shows a false "Falta cobrar".
    const legacy = {
      id: "order_paid_short",
      storeId: "store_1",
      customerId: "customer_1",
      productName: "A",
      quantity: 2,
      price: 100,
      deposit: 100,
      status: "paid",
      createdAt: "2026-01-01",
      updatedAt: "2026-01-02",
    };
    const migrated = migrateOrder(legacy);
    expect(migrated.orderStatus).toBe("delivered");
    expect(migrated.deposit).toBe(200);
    expect(migrated.paymentStatus).toBe("paid");
    expect(orderTotals(migrated).balance).toBe(0);
  });

  it("maps status buckets and warns without blocking tier edits", () => {
    expect(effectiveOrderStatus({ status: "bought" })).toBe("preparing");
    expect(orderBucket(base({ orderStatus: "delivered", deposit: 0 }))).toBe("active");
    expect(orderBucket(base({ orderStatus: "delivered", deposit: 300 }))).toBe("completed");
    expect(tierWarning({ quantity: 2, subtotal: 200 }, { id: "t", label: "Mayoreo", order: 1, minPieces: 5 })).toContain("5 piezas");
    expect(tierWarning({ quantity: 1, subtotal: 200 }, { id: "t", label: "Iconic", order: 1, minAmount: 1000 })).toContain("$1,000");
    expect(orderReference("order_abc-123")).toBe("ABC123");
  });
});


describe("lineId — identidad estable de línea (E1)", () => {
  const legacy = {
    id: "o1",
    storeId: "s1",
    customerId: "c1",
    items: [
      { productId: "p1", productName: "Anillo", quantity: 2, unitPrice: 50, subtotal: 100 },
      { productId: "p2", productName: "Aretes", quantity: 1, unitPrice: 30, subtotal: 30 },
    ],
    deposit: 0,
    orderStatus: "asked" as const,
    createdAt: "2026-01-01",
    updatedAt: "2026-01-02",
  };

  it("normaliza pedidos v2 existentes sin identidad de línea", () => {
    const order = { ...migrateOrder(legacy), items: [{ ...legacy.items[0] }] };
    const [normalized] = migrateOrders([order]);
    expect(normalized.items[0].lineId).toBe("o1_L0");
    expect(migrateOrders([normalized])[0]).toBe(normalized);
  });

  it("asigna lineId determinista orderId_Lindex en la primera migración", () => {
    const migrated = migrateOrder(legacy);
    expect(migrated.items[0].lineId).toBe("o1_L0");
    expect(migrated.items[1].lineId).toBe("o1_L1");
  });

  it("es estable: re-migrar conserva los lineIds ya asignados", () => {
    const once = migrateOrder(legacy);
    // Simulate a persisted edit: first line renamed, order kept in v2 shape.
    const edited = { ...once, items: [...once.items.slice(1), once.items[0]] };
    const again = migrateOrder(edited);
    expect(again.items.map((i) => i.lineId)).toEqual(["o1_L1", "o1_L0"]);
  });

  it("conserva el lineId que traía la línea (ediciones v2)", () => {
    const withIds = migrateOrder({ ...legacy, items: [{ ...legacy.items[0], lineId: "custom_9" }, legacy.items[1]] });
    expect(withIds.items[0].lineId).toBe("custom_9");
  });
});

describe("installment fields survive migration (#165)", () => {
  const plan = { count: 6, frequency: "monthly" as const, firstDueDate: "2026-11-15", agreedAt: "2026-11-01", agreedBy: "u1" };

  it("keeps the plan, the reservation mark and the history verbatim", () => {
    const migrated = migrateOrder(base({
      installments: plan,
      installmentsReservedAt: "2026-11-02T10:00:00.000Z",
      installmentsHistory: [{ ...plan, count: 3, replacedAt: "2026-11-02T09:00:00.000Z" }],
    }));
    expect(migrated.installments).toEqual(plan);
    expect(migrated.installmentsReservedAt).toBe("2026-11-02T10:00:00.000Z");
    expect(migrated.installmentsHistory).toEqual([{ ...plan, count: 3, replacedAt: "2026-11-02T09:00:00.000Z" }]);
  });

  it("drops a corrupt plan instead of inventing one", () => {
    for (const bad of [{ count: 0, frequency: "monthly", firstDueDate: "2026-11-15" }, { count: 2, frequency: "daily", firstDueDate: "2026-11-15" }, { count: 2, frequency: "monthly", firstDueDate: "" }]) {
      const migrated = migrateOrder(base({ installments: bad as Order["installments"] }));
      expect(migrated.installments).toBeUndefined();
    }
  });

  it("ordinary orders stay plan-free", () => {
    expect(migrateOrder(base()).installments).toBeUndefined();
  });
});

// #333: the delivery ledger and the saldo-gate authorization are evidence —
// the migration must carry them verbatim (UX review P1: a legacy paymentStatus
// used to erase them on every cloud load).
describe("migrateOrder conserva la evidencia de entregas (#333)", () => {
  it("arrastra el ledger y los sellos de autorización aunque el resto exija migración", () => {
    const legacy = {
      id: "o1",
      storeId: "s1",
      customerId: "c1",
      items: [{ productName: "Anillo", quantity: 2, unitPrice: 100, subtotal: 200 }], // no lineId → migration needed
      deposit: 150,
      orderStatus: "delivered",
      paymentStatus: "unpaid", // stale → forces the rebuild path
      deliveries: [
        { id: "dev1", orderId: "o1", storeId: "s1", deliveredAt: "2026-11-10", recordedAt: "2026-11-12T01:00:00.000Z", by: "u1", lines: [{ productId: "p1", quantity: 2 }] },
      ],
      deliveredWithBalanceCents: 5000,
      deliveredWithBalanceConfirmedAt: "2026-11-12T01:00:00.000Z",
      deliveredWithBalanceConfirmedBy: "u1",
    };
    const migrated = migrateOrder(legacy);
    expect(migrated.deliveries).toHaveLength(1);
    expect(migrated.deliveries![0].deliveredAt).toBe("2026-11-10");
    expect(migrated.deliveredWithBalanceCents).toBe(5000);
    expect(migrated.deliveredWithBalanceConfirmedBy).toBe("u1");
  });

  it("eventos mal formados se descartan (el ledger nunca se inventa)", () => {
    const migrated = migrateOrder({
      id: "o2", storeId: "s1", items: [{ productName: "X", quantity: 1, unitPrice: 1, subtotal: 1 }],
      deliveries: [{ id: "", orderId: "o2", storeId: "s1", deliveredAt: "2026-13-45", recordedAt: "", by: "", lines: [] }],
    });
    expect(migrated.deliveries).toBeUndefined();
  });
});

describe("legacyCollectDeposit (#362: Home/card one-tap collect)", () => {
  const base = (extra: Record<string, unknown> = {}) => ({
    id: "o1", storeId: "s1", customerId: "c1",
    items: [{ lineId: "l1", productName: "Pieza", quantity: 1, unitPrice: 1000, subtotal: 1000 }],
    deposit: 0, orderStatus: "confirmed" as const, paymentStatus: "unpaid" as const,
    createdAt: "", updatedAt: "",
    ...extra,
  });

  it("collects the NET pending — applied credit is never re-charged as cash", () => {
    // $1,000 total with $400 of sister credit applied → collect $600.
    expect(legacyCollectDeposit(base({ creditAppliedCents: 40000 }))).toBe(600);
  });

  it("an existing deposit adds exactly once; combined with credit it stays net", () => {
    expect(legacyCollectDeposit(base({ deposit: 300 }))).toBe(1000);
    expect(legacyCollectDeposit(base({ deposit: 300, creditAppliedCents: 40000 }))).toBe(600);
  });

  it("an incident refund lowers the effective total → the net follows", () => {
    expect(legacyCollectDeposit(base({
      incidents: [{
        id: "i1", productName: "Pieza", quantity: 1, reason: "Defecto",
        originalUnitPriceCents: 100000,
        // The incident takes $250 off the sale (refund owed back to the clienta).
        resolution: { kind: "refund", refundOwedCents: 25000, saleAdjustmentUnitCents: 25000 },
        events: [],
      }],
    }))).toBe(750);
  });

  it("a corrupt deposit never poisons the collect", () => {
    expect(legacyCollectDeposit(base({ deposit: Number.NaN }))).toBe(1000);
  });
});

describe("orderCountsTowardToPay — pedido convertido a punto de venta (#524)", () => {
  it("sale de «Falta cobrar» aunque siga confirmado; el pedido ordinario sigue contando", () => {
    expect(orderCountsTowardToPay(base({ orderStatus: "confirmed", convertedToPointId: "pt1" }))).toBe(false);
    expect(orderCountsTowardToPay(base({ orderStatus: "confirmed" }))).toBe(true);
  });
});

describe("orderBucket — pedido convertido (#524 una sola verdad de dinero)", () => {
  it("un pedido convertido es historial: no cuenta como activo ni pendiente", () => {
    const converted = base({ orderStatus: "confirmed", convertedToPointId: "store_olivia__mostrador" });
    expect(orderBucket(converted)).toBe("other");
    expect(orderCountsTowardToPay(converted)).toBe(false);
  });
});

describe("migrateOrder conserva el vínculo de conversión (#524)", () => {
  it("un pedido recargado no resucita como cobrable: convertedToPointId sobrevive a la migración", () => {
    const migrated = migrateOrder({
      id: "order_x", storeId: "s1", customerId: "c1",
      items: [{ productName: "Anillo", quantity: 1, unitPrice: 100, subtotal: 100 }],
      deposit: 0, orderStatus: "confirmed", paymentStatus: "unpaid",
      convertedToPointId: "s1__mostrador", createdAt: "2026-01-01", updatedAt: "2026-01-01",
    });
    expect(migrated.convertedToPointId).toBe("s1__mostrador");
    expect(orderBucket(migrated)).toBe("other");
    expect(orderCountsTowardToPay(migrated)).toBe(false);
  });
});
