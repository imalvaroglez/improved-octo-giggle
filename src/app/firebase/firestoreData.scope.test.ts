import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  collection: vi.fn(),
  getDocs: vi.fn(),
  onSnapshot: vi.fn(),
  query: vi.fn(),
  where: vi.fn(),
}));

vi.mock("firebase/firestore", async (importOriginal) => {
  const actual = await importOriginal<typeof import("firebase/firestore")>();
  return {
    ...actual,
    collection: mocks.collection,
    getDocs: mocks.getDocs,
    onSnapshot: mocks.onSnapshot,
    query: mocks.query,
    where: mocks.where,
  };
});

vi.mock("./config", () => ({ getFirebase: () => ({ db: {} }) }));

import { loadCloudState, subscribeCloudState } from "./firestoreData";
import type { AppUser } from "./auth";
import type { AppState } from "../../types";

const storeA = { id: "store-a", name: "Tienda A", memberUids: ["member-a"] };
const storeB = { id: "store-b", name: "Tienda B", memberUids: ["member-b"] };
const entityCollections = [
  "products", "categories", "suppliers", "purchases", "customers", "orders", "expenses",
  "supplierLinks", "rankingConfirmations", "points", "pointEntries", "pointOperations", "pointExhibitors",
];

function snapshot(rows: Array<{ id: string; [key: string]: unknown }>, fromCache = false) {
  return {
    docs: rows.map(({ id, ...data }) => ({ id, data: () => data })),
    empty: rows.length === 0,
    metadata: { fromCache },
  };
}

function stateForStore(stores: typeof storeA[], activeStoreId: string | null): AppState {
  return {
    stores: stores as AppState["stores"],
    activeStoreId,
    products: [], categories: [], suppliers: [], purchases: [], customers: [], orders: [], expenses: [],
    supplierLinks: [], rankingConfirmations: [], points: [], pointEntries: [], pointOperations: [], pointExhibitors: [],
  };
}

describe("loadCloudState store scope (#658)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.collection.mockImplementation((_db, name: string) => ({ name }));
    mocks.where.mockImplementation((field: string, operator: string, value: unknown) => ({ field, operator, value }));
    mocks.query.mockImplementation((base, ...constraints) => ({ base, constraints }));
    mocks.onSnapshot.mockImplementation(() => vi.fn());
    mocks.getDocs.mockImplementation(async (ref: { base?: { name: string }; name?: string; constraints?: Array<{ field: string; operator: string; value: unknown }> }) => {
      const name = ref.base?.name ?? ref.name;
      if (name === "stores") {
        const membership = ref.constraints?.find((constraint) => constraint.field === "memberUids");
        const stores = membership
          ? [storeA, storeB].filter((store) => store.memberUids.includes(membership.value as string))
          : [storeA, storeB];
        return snapshot(stores);
      }
      const storeId = ref.constraints?.find((constraint) => constraint.field === "storeId")?.value;
      return snapshot([{ id: `${name}-${String(storeId)}`, storeId }]);
    });
  });

  it("loads only store metadata before listeners, while preserving the selected store", async () => {
    const user: AppUser = { uid: "platform", email: "admin@store.os", role: "super_admin" };

    const state = await loadCloudState(user, "store-b");

    expect(state.stores.map((store) => store.id)).toEqual(["store-a", "store-b"]);
    expect(state.activeStoreId).toBe("store-b");
    expect(state.products).toEqual([]);
    expect(mocks.getDocs).toHaveBeenCalledTimes(1);
    expect(mocks.getDocs.mock.calls[0][0]).toEqual({ name: "stores" });
  });

  it("falls back to the first accessible store when a member requests another store", async () => {
    const user: AppUser = { uid: "member-a", email: "member@example.test", role: "member" };

    const state = await loadCloudState(user, "store-b");

    expect(state.stores.map((store) => store.id)).toEqual(["store-a"]);
    expect(state.activeStoreId).toBe("store-a");
    expect(state.products).toEqual([]);
    expect(mocks.getDocs).toHaveBeenCalledTimes(1);
  });

  it("does not query any business collection when the user has no accessible stores", async () => {
    const user: AppUser = { uid: "no-stores", email: "none@example.test", role: "member" };
    mocks.getDocs.mockImplementation(async (ref: { base?: { name: string }; name?: string }) =>
      snapshot(ref.base?.name === "stores" || ref.name === "stores" ? [] : [])
    );

    const state = await loadCloudState(user);

    expect(state.activeStoreId).toBeNull();
    expect(mocks.getDocs).toHaveBeenCalledTimes(1);
  });

  it("subscribes only to the selected store and never reloads business data for directory changes", () => {
    const user: AppUser = { uid: "platform", email: "admin@store.os", role: "super_admin" };
    const onChange = vi.fn();
    const onStoresChange = vi.fn();

    const initialState = stateForStore([storeA, storeB], "store-b");
    const unsubscribe = subscribeCloudState(user, initialState, onChange, vi.fn(), onStoresChange);

    const entitySubscriptions = mocks.onSnapshot.mock.calls
      .map(([ref]) => ref as { base?: { name: string }; name?: string; constraints?: Array<{ field: string; operator: string; value: unknown }> })
      .filter((ref) => entityCollections.includes(ref.base?.name ?? ref.name ?? ""));
    expect(entitySubscriptions).toHaveLength(entityCollections.length);
    expect(entitySubscriptions.every((ref) => ref.constraints?.some(
      (constraint) => constraint.field === "storeId" && constraint.operator === "==" && constraint.value === "store-b"
    ))).toBe(true);
    expect(mocks.onSnapshot.mock.calls.slice(1).every(([, options]) =>
      (options as { includeMetadataChanges?: boolean })?.includeMetadataChanges === true
    )).toBe(true);

    const storesListener = mocks.onSnapshot.mock.calls[0][1] as (value: ReturnType<typeof snapshot>) => void;
    storesListener(snapshot([storeA, storeB]));
    expect(onStoresChange).toHaveBeenCalledWith([storeA, storeB]);
    expect(onChange).not.toHaveBeenCalled();
    expect(mocks.getDocs).not.toHaveBeenCalled();

    for (const [ref, , listener] of mocks.onSnapshot.mock.calls.slice(1)) {
      const queryRef = ref as { base?: { name: string }; name?: string };
      (listener as (value: ReturnType<typeof snapshot>) => void)(snapshot([
        { id: `${queryRef.base?.name ?? queryRef.name}-b`, storeId: "store-b" },
      ]));
    }
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0][0].products).toEqual([{ id: "products-b", storeId: "store-b" }]);
    expect(onChange.mock.calls[0][0].orders).toEqual([{ id: "orders-b", storeId: "store-b" }]);

    const stopListeners = mocks.onSnapshot.mock.results.map((result) => result.value as ReturnType<typeof vi.fn>);
    unsubscribe();
    expect(stopListeners.every((stop) => stop.mock.calls.length === 1)).toBe(true);
  });

  it("preserves a server-confirmed empty directory during cache-only listener snapshots", () => {
    const user: AppUser = { uid: "new-member", email: "new@example.test", role: "member" };
    const onError = vi.fn();
    const onStoresChange = vi.fn();
    const initialState = stateForStore([], null);

    subscribeCloudState(user, initialState, vi.fn(), onError, onStoresChange);
    const storesListener = mocks.onSnapshot.mock.calls[0][1] as (value: ReturnType<typeof snapshot>) => void;

    storesListener(snapshot([], true));
    expect(onError).not.toHaveBeenCalled();
    expect(onStoresChange).not.toHaveBeenCalled();

    storesListener(snapshot([], false));
    expect(onError).not.toHaveBeenCalled();
    expect(onStoresChange).toHaveBeenCalledWith([]);

    storesListener(snapshot([], true));
    expect(onError).not.toHaveBeenCalled();

    storesListener(snapshot([storeA], false));
    expect(onStoresChange).toHaveBeenLastCalledWith([storeA]);
    storesListener(snapshot([], true));
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it("does not publish a store as ready from an empty business cache before the server responds", () => {
    const user: AppUser = { uid: "member-a", email: "member@example.test", role: "member" };
    const onChange = vi.fn();
    const initialState = stateForStore([storeA], "store-a");
    subscribeCloudState(user, initialState, onChange);

    const productListener = mocks.onSnapshot.mock.calls.find(([ref]) =>
      (ref as { base?: { name: string } }).base?.name === "products"
    )?.[2] as (value: ReturnType<typeof snapshot>) => void;
    productListener(snapshot([], true));
    for (const [ref, , listener] of mocks.onSnapshot.mock.calls.slice(1)) {
      if ((ref as { base?: { name: string } }).base?.name === "products") continue;
      (listener as (value: ReturnType<typeof snapshot>) => void)(snapshot([]));
    }
    expect(onChange).not.toHaveBeenCalled();

    productListener(snapshot([], false));
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0][0].activeStoreId).toBe("store-a");
  });

  it("unsubscribes listeners already installed when a later listener fails synchronously", () => {
    const user: AppUser = { uid: "member-a", email: "member@example.test", role: "member" };
    const stopDirectory = vi.fn();
    const stopProducts = vi.fn();
    mocks.onSnapshot.mockReset()
      .mockReturnValueOnce(stopDirectory)
      .mockReturnValueOnce(stopProducts)
      .mockImplementationOnce(() => { throw new Error("listener setup failed"); });

    expect(() => subscribeCloudState(user, stateForStore([storeA], "store-a"), vi.fn())).toThrow("listener setup failed");
    expect(stopDirectory).toHaveBeenCalledTimes(1);
    expect(stopProducts).toHaveBeenCalledTimes(1);
  });
});
