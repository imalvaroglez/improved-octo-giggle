import { describe, it, expect } from "vitest";
import { emptyAppState, reducer, newOrder, newProduct, type Action } from "./StoreProvider";
import type { AppState, Order, Product } from "../types";

// Reducer-level tests for the stock-reservation wiring (the only non-trivial
// state transition in the inventory feature). The provider's upsertOrder/
// deleteOrder methods compute the reservation delta and dispatch UPDATE_PRODUCT
// before the order action; here we exercise the same dispatch sequence the
// provider runs, to prove the resulting state is correct without mounting React.

function stateWithOneInventoryProduct(): { state: AppState; product: Product } {
  const state = { ...emptyAppState(), stores: [{ id: "store_1", name: "S1", slug: "s1", type: "inventory_tiered" as const, createdAt: "", updatedAt: "" }] };
  const store = state.stores[0];
  // Replace products with a single, fully-controlled inventory product.
  const product: Product = {
    ...newProduct(store.id),
    id: "inv-1",
    name: "Anillo control",
    storeId: store.id,
    quantityOnHand: 10,
    cost: 100,
    prices: { retail: 200 },
  } as Product;
  return { state: { ...state, products: [product], orders: [] }, product };
}

describe("reducer: stock reservation on order upsert", () => {
  it("decrements quantityOnHand when a new order reserves stock", () => {
    const { state, product } = stateWithOneInventoryProduct();
    const order: Order = {
      ...newOrder(state.stores[0].id),
      id: "ord-1",
      storeId: state.stores[0].id,
      productId: product.id,
      quantity: 3,
    };

    // Mirrors StoreProvider.upsertOrder: reservation dispatch, then order dispatch.
    const delta = -3;
    let next = reducer(state, {
      type: "UPDATE_PRODUCT",
      product: { ...product, quantityOnHand: product.quantityOnHand! + delta },
    });
    next = reducer(next, { type: "ADD_ORDER", order });

    expect(next.products[0].quantityOnHand).toBe(7);
    expect(next.orders).toHaveLength(1);
    expect(next.orders[0].quantity!).toBe(3);
  });

  it("adjusts by the delta when an existing order's quantity changes", () => {
    const { state, product } = stateWithOneInventoryProduct();
    const storeId = state.stores[0].id;
    const existing: Order = {
      ...newOrder(storeId),
      id: "ord-1",
      storeId,
      productId: product.id,
      quantity: 2,
    };
    // Start from a state where 2 are already reserved (qtyOnHand 10 -> 8).
    const reserved: AppState = {
      ...state,
      products: [{ ...product, quantityOnHand: 8 }],
      orders: [existing],
    };
    // Edit from 2 to 5 -> reserve 3 more.
    const next = reducer(reserved, {
      type: "UPDATE_PRODUCT",
      product: { ...product, quantityOnHand: 8 - 3, id: product.id } as Product,
    });
    expect(next.products[0].quantityOnHand).toBe(5);
  });

  it("allows quantityOnHand to go negative (back-order)", () => {
    const { state, product } = stateWithOneInventoryProduct();
    const order: Order = {
      ...newOrder(state.stores[0].id),
      id: "ord-big",
      storeId: state.stores[0].id,
      productId: product.id,
      quantity: 15, // more than the 10 on hand
    };
    let next = reducer(state, {
      type: "UPDATE_PRODUCT",
      product: { ...product, quantityOnHand: 10 - 15 },
    });
    next = reducer(next, { type: "ADD_ORDER", order });
    expect(next.products[0].quantityOnHand).toBe(-5);
  });

  it("does not change products when the order has no productId", () => {
    const { state } = stateWithOneInventoryProduct();
    const order: Order = {
      ...newOrder(state.stores[0].id),
      id: "ord-noprod",
      storeId: state.stores[0].id,
      // productId intentionally absent (legacy/encargo sin producto)
    };
    // Provider skips reservation when there is no productId — assert the
    // order alone doesn't touch the product.
    const next = reducer(state, { type: "ADD_ORDER", order });
    expect(next.products[0].quantityOnHand).toBe(10);
    expect(next.orders).toHaveLength(1);
  });
});

describe("reducer: stock release on order delete", () => {
  it("restores quantityOnHand when a reserved order is deleted", () => {
    const { state, product } = stateWithOneInventoryProduct();
    const storeId = state.stores[0].id;
    const order: Order = {
      ...newOrder(storeId),
      id: "ord-1",
      storeId,
      productId: product.id,
      quantity: 4,
    };
    const reserved: AppState = {
      ...state,
      products: [{ ...product, quantityOnHand: 6 }], // 10 - 4 already reserved
      orders: [order],
    };
    // Mirrors StoreProvider.deleteOrder: release then delete.
    let next = reducer(reserved, {
      type: "UPDATE_PRODUCT",
      product: { ...product, quantityOnHand: 6 + order.quantity! },
    });
    next = reducer(next, { type: "DELETE_ORDER", orderId: order.id });
    expect(next.products[0].quantityOnHand).toBe(10);
    expect(next.orders).toHaveLength(0);
  });
});

const storeA = { id: "a", name: "A", slug: "a", type: "inventory_tiered" as const, createdAt: "", updatedAt: "" };
const storeB = { id: "b", name: "B", slug: "b", type: "on_demand" as const, createdAt: "", updatedAt: "" };

describe("reducer: REPLACE_STATE preserves the active store on late syncs", () => {
  const state = (activeStoreId: string) =>
    ({ ...emptyAppState(), stores: [storeA, storeB], activeStoreId }) as AppState;

  it("keeps the current selection when the store still exists in the synced state", () => {
    const next = reducer(state("b"), { type: "REPLACE_STATE", state: { ...emptyAppState(), stores: [storeA, storeB], activeStoreId: "a" } as AppState });
    expect(next.activeStoreId).toBe("b");
  });

  it("falls back to the synced selection when the current store vanished", () => {
    const next = reducer(state("b"), { type: "REPLACE_STATE", state: { ...emptyAppState(), stores: [storeA], activeStoreId: "a" } as AppState });
    expect(next.activeStoreId).toBe("a");
  });

  it("accepts the synced selection on the first load (no stores yet, nothing active)", () => {
    const next = reducer(emptyAppState(), { type: "REPLACE_STATE", state: { ...emptyAppState(), stores: [storeA, storeB], activeStoreId: "b" } as AppState });
    expect(next.activeStoreId).toBe("b");
  });

  // #543 (reproducido en navegador): «Cambiar tienda» vacía la selección con las
  // tiendas ya cargadas. Una sincronización que llegara en ese instante cerraba
  // el selector «¿Quién opera hoy?» y ponía a la persona en una tienda que no
  // eligió.
  it("keeps the chooser open when a sync lands while the person is choosing a store", () => {
    const choosing = reducer(state("a"), { type: "SET_ACTIVE_STORE", storeId: "" });
    expect(choosing.activeStoreId).toBeNull();
    for (const type of ["REPLACE_CLOUD_STATE", "REPLACE_STATE"] as const) {
      const next = reducer(choosing, { type, state: { ...emptyAppState(), stores: [storeA, storeB], activeStoreId: "b" } as AppState });
      expect(next.activeStoreId).toBeNull();
      expect(next.stores).toHaveLength(2); // el resto de la sincronización sí entra
    }
  });
});

describe("reducer: supplier/purchase CRUD + cascade on store delete", () => {
  it("adds, updates, and deletes suppliers", () => {
    const state = { ...emptyAppState(), stores: [{ id: "store_1", name: "S1", slug: "s1", type: "inventory_tiered" as const, createdAt: "", updatedAt: "" }], activeStoreId: "store_1" };
    const storeId = state.stores[0].id;
    const s = { id: "sup-1", storeId, name: "Platería", createdAt: "", updatedAt: "" };
    let next = reducer(state, { type: "ADD_SUPPLIER", supplier: s });
    expect(next.suppliers.some((x) => x.id === "sup-1")).toBe(true);
    next = reducer(next, { type: "UPDATE_SUPPLIER", supplier: { ...s, name: "Platería GDL" } });
    expect(next.suppliers.find((x) => x.id === "sup-1")?.name).toBe("Platería GDL");
    next = reducer(next, { type: "DELETE_SUPPLIER", supplierId: "sup-1" });
    expect(next.suppliers.some((x) => x.id === "sup-1")).toBe(false);
  });

  it("adds and deletes purchases", () => {
    const state = { ...emptyAppState(), stores: [{ id: "store_1", name: "S1", slug: "s1", type: "inventory_tiered" as const, createdAt: "", updatedAt: "" }], activeStoreId: "store_1" };
    const storeId = state.stores[0].id;
    const p = {
      id: "pur-1", storeId, date: "2026-08-04", lines: [],
      subtotal: 0, totalConfirmed: 0, createdAt: "", updatedAt: "",
    };
    let next = reducer(state, { type: "ADD_PURCHASE", purchase: p });
    expect(next.purchases.some((x) => x.id === "pur-1")).toBe(true);
    next = reducer(next, { type: "DELETE_PURCHASE", purchaseId: "pur-1" });
    expect(next.purchases.some((x) => x.id === "pur-1")).toBe(false);
  });

  it("cascades supplier + purchase cleanup on DELETE_STORE", () => {
    const state = { ...emptyAppState(), stores: [
      { id: "store_1", name: "S1", slug: "s1", type: "inventory_tiered" as const, createdAt: "", updatedAt: "" },
      { id: "store_2", name: "S2", slug: "s2", type: "inventory_tiered" as const, createdAt: "", updatedAt: "" },
    ], activeStoreId: "store_1" };
    const storeId = state.stores[0].id;
    const other = "store_2";
    const seeded: AppState = {
      ...state,
      suppliers: [
        { id: "s-a", storeId, name: "A", createdAt: "", updatedAt: "" },
        { id: "s-b", storeId: other, name: "B", createdAt: "", updatedAt: "" },
      ],
      purchases: [
        { id: "p-a", storeId, date: "2026-08-04", lines: [], subtotal: 0, totalConfirmed: 0, createdAt: "", updatedAt: "" },
        { id: "p-b", storeId: other, date: "2026-08-04", lines: [], subtotal: 0, totalConfirmed: 0, createdAt: "", updatedAt: "" },
      ],
      expenses: [{ id: "e-a", storeId }, { id: "e-b", storeId: other }] as never,
      points: [{ id: "pt-a", storeId }, { id: "pt-b", storeId: other }] as never,
      pointEntries: [{ id: "pe-a", storeId }, { id: "pe-b", storeId: other }] as never,
      pointOperations: [{ id: "po-a", storeId }, { id: "po-b", storeId: other }] as never,
      pointExhibitors: [{ id: "px-a", storeId }, { id: "px-b", storeId: other }] as never,
    };
    const next = reducer(seeded, { type: "DELETE_STORE", storeId });
    expect(next.suppliers.map((s) => s.id)).toEqual(["s-b"]);
    expect(next.activeStoreId).toBe(other);
    expect(next.purchases.map((p) => p.id)).toEqual(["p-b"]);
    expect(next.expenses).toEqual([{ id: "e-b", storeId: other }]);
    expect(next.points).toEqual([{ id: "pt-b", storeId: other }]);
    expect(next.pointEntries).toEqual([{ id: "pe-b", storeId: other }]);
    expect(next.pointOperations).toEqual([{ id: "po-b", storeId: other }]);
    expect(next.pointExhibitors).toEqual([{ id: "px-b", storeId: other }]);
  });
});

// #232: the cloud listener can REPLACE state with a snapshot that already
// contains the entity a pending upsert is about to ADD (stale closure chose
// ADD). Every ADD_* must therefore be an idempotent upsert-by-id, like
// ADD_EXPENSE already was — otherwise the entity shows twice (e.g. the same
// clienta twice in the order form's picker, silently breaking exact-name
// binding) until a reload.
describe("reducer: ADD_* dispatches are idempotent (cloud listener race #232)", () => {
  const store = { id: "store_1", name: "S1", slug: "s1", type: "inventory_tiered" as const, createdAt: "", updatedAt: "" };
  const cases = [
    { name: "product", first: { ...newProduct(store.id), id: "p1", name: "Uno" }, second: { ...newProduct(store.id), id: "p1", name: "Dos" }, add: (e: unknown) => ({ type: "ADD_PRODUCT", product: e as Product }), key: "products", pick: (s: AppState) => s.products },
    { name: "category", first: { id: "c1", storeId: store.id, name: "Cat", order: 0 }, second: { id: "c1", storeId: store.id, name: "Cat2", order: 1 }, add: (e: unknown) => ({ type: "ADD_CATEGORY", category: e as never }), pick: (s: AppState) => s.categories },
    { name: "supplier", first: { id: "sup1", storeId: store.id, name: "Prov" }, second: { id: "sup1", storeId: store.id, name: "Prov2" }, add: (e: unknown) => ({ type: "ADD_SUPPLIER", supplier: e as never }), pick: (s: AppState) => s.suppliers },
    { name: "purchase", first: { id: "pu1", storeId: store.id, lines: [], status: "draft" }, second: { id: "pu1", storeId: store.id, lines: [], status: "received" }, add: (e: unknown) => ({ type: "ADD_PURCHASE", purchase: e as never }), pick: (s: AppState) => s.purchases },
    { name: "customer", first: { id: "cu1", storeId: store.id, name: "Clienta" }, second: { id: "cu1", storeId: store.id, name: "Clienta editada" }, add: (e: unknown) => ({ type: "ADD_CUSTOMER", customer: e as never }), pick: (s: AppState) => s.customers },
    { name: "order", first: { ...newOrder(store.id), id: "o1", storeId: store.id }, second: { ...newOrder(store.id), id: "o1", storeId: store.id, notes: "editada" }, add: (e: unknown) => ({ type: "ADD_ORDER", order: e as Order }), pick: (s: AppState) => s.orders },
    { name: "store", first: store, second: { ...store, name: "S1 editada" }, add: (e: unknown) => ({ type: "ADD_STORE", store: e as never }), pick: (s: AppState) => s.stores },
  ] as const;

  it.each(cases)("ADD %s twice with the same id keeps one copy and the latest version", ({ first, second, add, pick }) => {
    const base: AppState = { ...emptyAppState(), stores: [store] };
    const once = reducer(base, add(first) as Action);
    const twice = reducer(once, add(second) as Action);
    const list = pick(twice) as Array<{ id: string }>;
    expect(list.filter((x) => x.id === (first as { id: string }).id)).toHaveLength(1);
    expect(list.find((x) => x.id === (first as { id: string }).id)).toMatchObject(second);
  });
});
