// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StoreProvider, useStore } from "./StoreProvider";
import type { AppState, Store, Product } from "../types";
import { SyncErrorNoticeView } from "./App";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";

const mocks = vi.hoisted(() => ({
  user: { uid: "uid-a", email: "a@example.com", role: "super_admin" as "super_admin" | "member" },
  preferredStoreId: null as string | null,
  loadCloudState: vi.fn<(user?: unknown, requestedStoreId?: string | null) => Promise<AppState>>(),
  subscribeCloudState: vi.fn(),
  deleteEntity: vi.fn(),
  unprojectPublicForStore: vi.fn(),
  retainStoreEvidence: vi.fn(async () => {}),
  reload: vi.fn(),
  saveProduct: vi.fn(),
  upsertPublicProduct: vi.fn(),
  saveEntity: vi.fn(),
  claimSlug: vi.fn(),
  projectPublicForStore: vi.fn(),
  ensureStoreFinancials: vi.fn(),
  loadCardPayments: vi.fn(),
}));

vi.mock("./firebase/AuthProvider", () => ({
  useAuth: () => ({ user: mocks.user, authReady: true, enabled: true, error: null, signOut: vi.fn() }),
}));
vi.mock("./firebase/config", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./firebase/config")>();
  return {
    ...actual,
    isFirebaseConfigured: () => true,
  };
});
vi.mock("./firebase/firestoreData", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./firebase/firestoreData")>();
  return {
    ...actual,
    loadCloudState: mocks.loadCloudState,
    subscribeCloudState: mocks.subscribeCloudState,
    deleteEntity: mocks.deleteEntity,
    unprojectPublicForStore: mocks.unprojectPublicForStore,
    retainStoreEvidence: mocks.retainStoreEvidence,
    saveEntity: mocks.saveEntity,
    claimSlug: mocks.claimSlug,
    projectPublicForStore: mocks.projectPublicForStore,
    ensureStoreFinancials: mocks.ensureStoreFinancials,
    loadCardPayments: mocks.loadCardPayments,
    saveProductPreservingConcurrentTx: mocks.saveProduct,
    upsertPublicProduct: mocks.upsertPublicProduct,
  };
});
vi.mock("../lib/storage", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/storage")>();
  return {
    ...actual,
    loadPreferredStoreId: () => mocks.preferredStoreId,
    savePreferredStoreId: vi.fn((storeId: string | null) => { mocks.preferredStoreId = storeId; }),
  };
});

const store: Store = {
  id: "store-a",
  name: "Tienda A",
  slug: "tienda-a",
  type: "inventory_tiered",
  ownerUid: "uid-a",
  memberUids: ["uid-a"],
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};
const otherStore: Store = {
  ...store,
  id: "store-b",
  name: "Tienda B",
  slug: "tienda-b",
};
const testState: AppState = {
  stores: [store],
  activeStoreId: store.id,
  products: [],
  categories: [],
  suppliers: [],
  purchases: [],
  customers: [],
  orders: [],
  expenses: [],
  points: [],
  pointEntries: [],
  pointOperations: [],
  pointExhibitors: [],
};

function Wrapper({ children }: { children: React.ReactNode }) {
  return <StoreProvider>{children}</StoreProvider>;
}

async function waitForCloudHydration() {
  await waitFor(() => expect(mocks.loadCloudState).toHaveBeenCalled());
}

describe("StoreProvider background save errors", () => {
  beforeEach(() => {
    mocks.user = { uid: "uid-a", email: "a@example.com", role: "super_admin" };
    mocks.preferredStoreId = null;
    mocks.loadCloudState.mockResolvedValue(testState);
    mocks.subscribeCloudState.mockImplementation((_user, initialState, onChange) => {
      onChange(initialState);
      return () => {};
    });
    mocks.deleteEntity.mockReset().mockResolvedValue(undefined);
    mocks.unprojectPublicForStore.mockReset().mockResolvedValue(undefined);
    mocks.saveEntity.mockReset().mockResolvedValue(undefined);
    mocks.claimSlug.mockReset().mockResolvedValue(undefined);
    mocks.projectPublicForStore.mockReset().mockResolvedValue(undefined);
    mocks.loadCloudState.mockClear();
  });

  afterEach(() => cleanup());

  it("shows a rejected background write and clears it after a successful retry", async () => {
    // #375: entity deletes are allSettled (a denial must not abort the chain),
    // so the honest-error vehicle is the AWAITED retention step.
    mocks.retainStoreEvidence.mockReset().mockRejectedValueOnce(new Error("permission-denied")).mockResolvedValue(undefined);
    const { result } = renderHook(() => useStore(), { wrapper: Wrapper });
    await waitForCloudHydration();

    act(() => result.current.deleteStore(store.id));
    // CI load: the rejected background write can take longer than the default
    // 1s waitFor window when two workflow runs share a runner (same family as
    // the credit-retry race) — give the honest-error path real room.
    await waitFor(() => expect(result.current.syncError?.label).toBe("eliminar la tienda"), { timeout: 5000 });

    const notice = render(
      <SyncErrorNoticeView
        syncError={result.current.syncError}
        onDismiss={result.current.dismissSyncError}
      />
    );
    expect(screen.getByRole("alert").textContent).toContain("No se pudo eliminar la tienda.");
    fireEvent.click(screen.getByRole("button", { name: "Reintentar" }));

    await waitFor(() => expect(mocks.retainStoreEvidence).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(result.current.syncError).toBeNull());
    notice.unmount();
  });

  it("ignores a failed write from a previous UID and prevents its retry under the new UID", async () => {
    let rejectOldWrite!: (error: Error) => void;
    mocks.retainStoreEvidence.mockReset().mockImplementationOnce(() => new Promise<void>((_resolve, reject) => {
      rejectOldWrite = reject;
    }));
    const { result, rerender } = renderHook(() => useStore(), { wrapper: Wrapper });
    await waitForCloudHydration();

    act(() => result.current.deleteStore(store.id));
    await waitFor(() => expect(mocks.retainStoreEvidence).toHaveBeenCalledTimes(1));
    mocks.user = { uid: "uid-b", email: "b@example.com", role: "member" };
    rerender();
    await waitFor(() => expect(mocks.loadCloudState).toHaveBeenCalledTimes(2));
    expect(mocks.loadCloudState).toHaveBeenLastCalledWith(expect.objectContaining({ uid: "uid-b" }), undefined);
    await act(async () => rejectOldWrite(new Error("permission-denied")));
    await waitFor(() => expect(result.current.syncError).toBeNull());
    expect(mocks.retainStoreEvidence).toHaveBeenCalledTimes(1);
  });

  it("does not let a retry from the old UID write after the account changes", async () => {
    mocks.retainStoreEvidence.mockReset().mockRejectedValueOnce(new Error("permission-denied")).mockResolvedValue(undefined);
    const { result, rerender } = renderHook(() => useStore(), { wrapper: Wrapper });
    await waitForCloudHydration();

    act(() => result.current.deleteStore(store.id));
    await waitFor(() => expect(result.current.syncError).not.toBeNull());
    const staleRetry = result.current.syncError!.retry;

    mocks.user = { uid: "uid-b", email: "b@example.com", role: "member" };
    rerender();
    await waitFor(() => expect(result.current.syncError).toBeNull());
    await act(async () => staleRetry());

    expect(mocks.retainStoreEvidence).toHaveBeenCalledTimes(1);
  });
});

describe("StoreProvider cloud hydration races", () => {
  beforeEach(() => {
    mocks.user = { uid: "uid-a", email: "a@example.com", role: "super_admin" };
    mocks.loadCloudState.mockReset().mockResolvedValue(testState);
    mocks.subscribeCloudState.mockImplementation((_user, initialState, onChange) => {
      onChange(initialState);
      return () => {};
    });
    mocks.deleteEntity.mockReset().mockResolvedValue(undefined);
    mocks.unprojectPublicForStore.mockReset().mockResolvedValue(undefined);
  });

  afterEach(() => cleanup());

  it("ignores a stale cloud hydration from the previous account", async () => {
    let resolveOldLoad!: (state: AppState) => void;
    const staleState: AppState = {
      ...testState,
      stores: [{ ...store, id: "stale", name: "Tienda ajena" }],
      activeStoreId: "stale",
    };
    const freshState: AppState = {
      ...testState,
      stores: [{ ...store, id: "fresh", name: "Tienda B" }],
      activeStoreId: "fresh",
    };
    mocks.loadCloudState
      .mockImplementationOnce(() => new Promise<AppState>((resolve) => { resolveOldLoad = resolve; }))
      .mockResolvedValueOnce(freshState);
    const { result, rerender } = renderHook(() => useStore(), { wrapper: Wrapper });
    await waitFor(() => expect(mocks.loadCloudState).toHaveBeenCalledTimes(1));

    mocks.user = { uid: "uid-b", email: "b@example.com", role: "member" };
    rerender();
    // The new account hydrates normally.
    await waitFor(() => expect(result.current.state.stores.some((s) => s.id === "fresh")).toBe(true));

    // The previous account's read lands late: it must never reach the provider.
    await act(async () => resolveOldLoad(staleState));
    expect(result.current.state.stores.some((s) => s.id === "stale")).toBe(false);
    expect(result.current.state.stores.some((s) => s.id === "fresh")).toBe(true);
  });

  it("ignores a stale load failure from the previous account", async () => {
    let rejectOldLoad!: (error: Error) => void;
    mocks.loadCloudState
      .mockImplementationOnce(() => new Promise<AppState>((_resolve, reject) => { rejectOldLoad = reject; }))
      .mockResolvedValueOnce(testState);
    const { result, rerender } = renderHook(() => useStore(), { wrapper: Wrapper });
    await waitFor(() => expect(mocks.loadCloudState).toHaveBeenCalledTimes(1));

    mocks.user = { uid: "uid-b", email: "b@example.com", role: "member" };
    rerender();
    await waitFor(() => expect(mocks.loadCloudState).toHaveBeenCalledTimes(2));

    // A failure of the old account's read must not raise an error screen (the
    // load-failure channel in the cloud-only world) nor a sync notice under
    // the new session.
    await act(async () => rejectOldLoad(new Error("permission-denied")));
    expect(result.current.stateError).toBeNull();
    expect(result.current.stateStatus).not.toBe("error");
    expect(result.current.syncError).toBeNull();
  });

  it("clears the previous store, replaces its listener, and ignores a late snapshot after switching", async () => {
    const productA = { id: "product-a", storeId: store.id, name: "A", category: "other" } as Product;
    const productB = { id: "product-b", storeId: otherStore.id, name: "B", category: "other" } as Product;
    const stateA = { ...testState, stores: [store, otherStore], activeStoreId: store.id, products: [productA] };
    const stateB = { ...testState, stores: [store, otherStore], activeStoreId: otherStore.id, products: [productB] };
    let resolveStoreB!: (state: AppState) => void;
    mocks.loadCloudState.mockReset()
      .mockResolvedValueOnce(stateA)
      .mockImplementationOnce(() => new Promise<AppState>((resolve) => { resolveStoreB = resolve; }));
    const stopStoreA = vi.fn();
    const stopStoreB = vi.fn();
    mocks.subscribeCloudState.mockReset()
      .mockImplementationOnce((_user, initialState, onChange) => { onChange(initialState); return stopStoreA; })
      .mockImplementationOnce((_user, initialState, onChange) => { onChange(initialState); return stopStoreB; });

    const { result } = renderHook(() => useStore(), { wrapper: Wrapper });
    await waitFor(() => expect(result.current.state.products).toMatchObject([productA]));
    expect(mocks.subscribeCloudState.mock.calls[0][1].activeStoreId).toBe(store.id);
    const lateStoreAUpdate = mocks.subscribeCloudState.mock.calls[0][2] as (state: AppState) => void;

    act(() => result.current.setActiveStore(otherStore.id));
    expect(result.current.state.activeStoreId).toBe(otherStore.id);
    expect(result.current.state.products).toEqual([]);
    expect(result.current.stateStatus).toBe("loading");
    await waitFor(() => expect(mocks.loadCloudState).toHaveBeenCalledTimes(2));
    expect(stopStoreA).toHaveBeenCalledTimes(1);

    await act(async () => resolveStoreB(stateB));
    await waitFor(() => expect(result.current.state.products).toMatchObject([productB]));
    await act(async () => lateStoreAUpdate(stateA));
    expect(result.current.state.activeStoreId).toBe(otherStore.id);
    expect(result.current.state.products).toMatchObject([productB]);
    expect(mocks.subscribeCloudState.mock.calls[1][1].activeStoreId).toBe(otherStore.id);
  });

  it("subscribes to the new store after addStore and holds loading until its data arrives", async () => {
    const createdStore = { ...store, id: "created-store", name: "Tienda nueva", slug: "tienda-nueva" };
    mocks.loadCloudState.mockReset().mockResolvedValueOnce(testState).mockImplementationOnce((_user, requestedStoreId) => Promise.resolve({
      ...testState,
      stores: [store, { ...createdStore, id: requestedStoreId ?? createdStore.id }],
      activeStoreId: requestedStoreId ?? createdStore.id,
    }));
    mocks.subscribeCloudState.mockReset().mockImplementation((_user, initialState, onChange) => {
      onChange(initialState);
      return () => {};
    });
    const { result } = renderHook(() => useStore(), { wrapper: Wrapper });
    await waitFor(() => expect(result.current.stateStatus).toBe("ready"));

    let created!: Store;
    await act(async () => {
      created = await result.current.addStore({ ...createdStore, id: undefined, createdAt: undefined, updatedAt: undefined } as never);
    });
    await waitFor(() => expect(mocks.loadCloudState).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(mocks.subscribeCloudState).toHaveBeenCalledTimes(2));
    expect(mocks.subscribeCloudState.mock.calls[1][1].activeStoreId).toBe(created.id);
    expect(result.current.stateStatus).toBe("ready");
  });

  it("keeps a listener failure visible after another listener publishes healthy data", async () => {
    let publish!: (state: AppState) => void;
    let reportError!: (error: Error) => void;
    mocks.subscribeCloudState.mockReset().mockImplementation((_user, initialState, onChange, onError) => {
      publish = onChange;
      reportError = onError;
      onChange(initialState);
      return () => {};
    });
    const { result } = renderHook(() => useStore(), { wrapper: Wrapper });
    await waitFor(() => expect(result.current.stateStatus).toBe("ready"));

    act(() => reportError(new Error("listener failed")));
    await waitFor(() => expect(result.current.stateStatus).toBe("error"));
    act(() => publish(testState));
    expect(result.current.stateStatus).toBe("error");
  });

  it("ignores a financial-position response that arrives after switching stores", async () => {
    const stateA = { ...testState, stores: [store, otherStore], activeStoreId: store.id };
    const stateB = { ...stateA, activeStoreId: otherStore.id };
    mocks.loadCloudState.mockReset().mockResolvedValueOnce(stateA).mockResolvedValueOnce(stateB);
    mocks.subscribeCloudState.mockReset().mockImplementation((_user, initialState, onChange) => {
      onChange(initialState);
      return () => {};
    });
    let resolveMarker!: (value: { activatedAt: string }) => void;
    let resolveCards!: (value: []) => void;
    mocks.ensureStoreFinancials.mockReset().mockImplementationOnce(() => new Promise((resolve) => { resolveMarker = resolve; }));
    mocks.loadCardPayments.mockReset().mockImplementationOnce(() => new Promise((resolve) => { resolveCards = resolve; }));
    const { result } = renderHook(() => useStore(), { wrapper: Wrapper });
    await waitFor(() => expect(result.current.stateStatus).toBe("ready"));

    let pending!: Promise<void>;
    act(() => { pending = result.current.loadFinancialPosition(); });
    await waitFor(() => expect(mocks.loadCardPayments).toHaveBeenCalledTimes(1));
    act(() => result.current.setActiveStore(otherStore.id));
    await waitFor(() => expect(result.current.state.activeStoreId).toBe(otherStore.id));
    await act(async () => {
      resolveMarker({ activatedAt: "2026-01-01" });
      resolveCards([]);
      await pending;
    });

    expect(result.current.financial).toMatchObject({ status: "idle", cardPayments: [] });
  });

  it("ignores a slower store load after switching back to the original store", async () => {
    const productA = { id: "product-a", storeId: store.id, name: "A", category: "other" } as Product;
    const productB = { id: "product-b", storeId: otherStore.id, name: "B", category: "other" } as Product;
    const stateA = { ...testState, stores: [store, otherStore], activeStoreId: store.id, products: [productA] };
    const stateB = { ...testState, stores: [store, otherStore], activeStoreId: otherStore.id, products: [productB] };
    let resolveStoreB!: (state: AppState) => void;
    mocks.loadCloudState.mockReset()
      .mockResolvedValueOnce(stateA)
      .mockImplementationOnce(() => new Promise<AppState>((resolve) => { resolveStoreB = resolve; }))
      .mockResolvedValueOnce(stateA);
    mocks.subscribeCloudState.mockReset().mockImplementation((_user, initialState, onChange) => {
      onChange(initialState);
      return () => {};
    });

    const { result } = renderHook(() => useStore(), { wrapper: Wrapper });
    await waitFor(() => expect(result.current.state.products).toMatchObject([productA]));

    act(() => result.current.setActiveStore(otherStore.id));
    await waitFor(() => expect(mocks.loadCloudState).toHaveBeenCalledTimes(2));
    act(() => result.current.setActiveStore(store.id));
    await waitFor(() => expect(mocks.loadCloudState).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(result.current.state.products).toMatchObject([productA]));

    await act(async () => resolveStoreB(stateB));
    expect(result.current.state.activeStoreId).toBe(store.id);
    expect(result.current.state.products).toMatchObject([productA]);
  });

  it("starts the next store load before active-store deletion cleanup finishes", async () => {
    const stateA = { ...testState, stores: [store, otherStore], activeStoreId: store.id };
    const stateB = { ...testState, stores: [otherStore], activeStoreId: otherStore.id };
    mocks.loadCloudState.mockReset().mockResolvedValueOnce(stateA).mockResolvedValueOnce(stateB);
    mocks.subscribeCloudState.mockReset().mockImplementation((_user, initialState, onChange) => {
      onChange(initialState);
      return () => {};
    });
    let finishCleanup!: () => void;
    mocks.retainStoreEvidence.mockReset().mockImplementationOnce(() => new Promise<void>((resolve) => { finishCleanup = resolve; }));
    const { result } = renderHook(() => useStore(), { wrapper: Wrapper });
    await waitFor(() => expect(result.current.stateStatus).toBe("ready"));

    act(() => result.current.deleteStore(store.id));
    await waitFor(() => expect(mocks.loadCloudState).toHaveBeenCalledTimes(2));
    expect(result.current.state.activeStoreId).toBe(otherStore.id);
    expect(result.current.stateStatus).toBe("ready");
    await act(async () => finishCleanup());
  });

  it("sets loading synchronously when retrying a failed cloud load", async () => {
    let resolveRetry!: (state: AppState) => void;
    mocks.loadCloudState.mockReset()
      .mockRejectedValueOnce(new Error("offline"))
      .mockImplementationOnce(() => new Promise<AppState>((resolve) => { resolveRetry = resolve; }));
    const { result } = renderHook(() => useStore(), { wrapper: Wrapper });
    await waitFor(() => expect(result.current.stateStatus).toBe("error"));

    act(() => result.current.retryStateLoad());
    expect(result.current.stateStatus).toBe("loading");
    await waitFor(() => expect(mocks.loadCloudState).toHaveBeenCalledTimes(2));
    await act(async () => resolveRetry(testState));
    await waitFor(() => expect(result.current.stateStatus).toBe("ready"));
  });

  it("restores the preferred store when its directory snapshot arrives before business snapshots", async () => {
    mocks.preferredStoreId = store.id;
    mocks.loadCloudState.mockReset().mockResolvedValue(testState);
    mocks.subscribeCloudState.mockReset().mockImplementation((_user, initialState, publish, _onError, publishStores) => {
      publishStores?.(initialState.stores);
      publish(initialState);
      return () => {};
    });

    const { result } = renderHook(() => useStore(), { wrapper: Wrapper });
    await waitFor(() => expect(result.current.stateStatus).toBe("ready"));

    expect(result.current.state.activeStoreId).toBe(store.id);
  });
});


describe("#489 product save vs public projection failure", () => {
  afterEach(() => cleanup());

  it("rejects a failed canonical write without dispatching stock or starting publication", async () => {
    const baseline = { id: "watch", storeId: store.id, name: "Reloj prueba", category: "other", quantityOnHand: 0, createdAt: store.createdAt, updatedAt: store.updatedAt } as Product;
    mocks.user = { uid: "uid-a", email: "a@example.com", role: "super_admin" };
    mocks.loadCloudState.mockReset().mockResolvedValue({ ...testState, products: [baseline] });
    mocks.subscribeCloudState.mockImplementation((_user, initialState, onChange) => {
      onChange(initialState);
      return () => {};
    });
    mocks.saveProduct.mockReset().mockRejectedValueOnce(new Error("permission-denied"));
    mocks.upsertPublicProduct.mockReset();
    const { result } = renderHook(() => useStore(), { wrapper: Wrapper });
    await waitFor(() => expect(result.current.state.products).toHaveLength(1));
    await act(async () => {
      await expect(result.current.upsertProduct({ ...baseline, quantityOnHand: 1 }, baseline)).rejects.toThrow("permission-denied");
    });
    expect(result.current.state.products[0].quantityOnHand).toBe(0);
    expect(mocks.upsertPublicProduct).not.toHaveBeenCalled();
    expect(result.current.syncError).toBeNull();
  });

  it("commits stock once and retries ONLY the failed public projection", async () => {
    const baseline = { id: "watch", storeId: store.id, name: "Reloj prueba", category: "other", quantityOnHand: 0, createdAt: store.createdAt, updatedAt: store.updatedAt } as Product;
    let shelf = 0;
    mocks.user = { uid: "uid-a", email: "a@example.com", role: "super_admin" };
    mocks.loadCloudState.mockReset().mockResolvedValue({ ...testState, products: [baseline] });
    mocks.subscribeCloudState.mockImplementation((_user, initialState, onChange) => {
      onChange(initialState);
      return () => {};
    });
    mocks.saveProduct.mockReset().mockImplementation(async (base: Product, next: Product) => {
      // Same delta contract as the real transaction; replay would inflate 1→2.
      shelf += (next.quantityOnHand ?? 0) - (base.quantityOnHand ?? 0);
      return { ...next, quantityOnHand: shelf };
    });
    mocks.upsertPublicProduct.mockReset().mockRejectedValueOnce(new Error("unavailable")).mockResolvedValue(undefined);
    const { result } = renderHook(() => useStore(), { wrapper: Wrapper });
    await waitFor(() => expect(result.current.state.products).toHaveLength(1));
    await act(async () => {
      await expect(result.current.upsertProduct({ ...baseline, quantityOnHand: 1 }, baseline)).resolves.toMatchObject({ quantityOnHand: 1 });
    });
    await waitFor(() => expect(result.current.syncError?.label).toBe("actualizar el catálogo público del producto guardado"));
    expect(shelf).toBe(1);
    expect(result.current.state.products[0].quantityOnHand).toBe(1);
    const retry = result.current.syncError!.retry;
    // Another session publishes a second product before this failure is retried.
    const added = { ...baseline, id: "watch-b", name: "Otra pieza" };
    const publish = mocks.subscribeCloudState.mock.calls[mocks.subscribeCloudState.mock.calls.length - 1][2];
    await act(async () => publish({ ...testState, products: [{ ...baseline, quantityOnHand: 1 }, added] }));
    await waitFor(() => expect(result.current.state.products).toHaveLength(2));
    await act(async () => retry());
    expect(mocks.upsertPublicProduct.mock.calls[1][2].map((p: Product) => p.id)).toContain("watch-b");
    expect(mocks.saveProduct).toHaveBeenCalledTimes(1);
    expect(mocks.upsertPublicProduct).toHaveBeenCalledTimes(2);
    expect(shelf).toBe(1);
    expect(result.current.syncError).toBeNull();
  });
});
