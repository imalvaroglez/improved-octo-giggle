// @vitest-environment jsdom
// #599 — the point's suggested commission is edited through the StoreProvider
// like the point's name (#581): the action requires a session, calls the
// adapter with the point as the dialog opened it, and applies the SAVED point
// to the state at once — the ficha shows the new suggestion immediately,
// not whenever the next full listener reload lands.
import { act, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AppState, PointOfSale, Store } from "../types";
import type { AppUser } from "./firebase/auth";

const hooks = vi.hoisted(() => ({
  user: null as AppUser | null,
  load: vi.fn(), subscribe: vi.fn(), commission: vi.fn(),
  snapshot: null as ((state: AppState) => void) | null,
}));
vi.mock("./firebase/AuthProvider", () => ({ useAuth: () => ({ user: hooks.user }) }));
vi.mock("./firebase/config", () => ({ isFirebaseConfigured: () => true, FIREBASE_EMULATOR_ENABLED: false }));
vi.mock("../lib/storage", () => ({
  loadState: () => ({ stores: [], activeStoreId: null, products: [], categories: [], suppliers: [], purchases: [], customers: [], orders: [] }),
  loadPreferredStoreId: () => null, savePreferredStoreId: vi.fn(), saveState: vi.fn(),
}));
vi.mock("./firebase/firestoreData", async (importOriginal) => ({
  ...await importOriginal<typeof import("./firebase/firestoreData")>(),
  loadCloudState: hooks.load,
  subscribeCloudState: hooks.subscribe,
  // The transaction itself is emulator-tested (pointCutCommission.emulator.test.ts).
  updatePointCommission: hooks.commission,
}));
import { StoreProvider, useStore } from "./StoreProvider";

const NOW = "2026-11-21T12:00:00.000Z";
const POINT: PointOfSale = {
  id: "s1__mostrador", storeId: "s1", name: "Mostrador centro", active: true, commissionRate: 0.2, createdAt: NOW, updatedAt: NOW,
};
const STORE: Store = {
  id: "s1", name: "Tienda", slug: "tienda", type: "inventory_tiered", ownerUid: "owner-1", memberUids: ["owner-1"], createdAt: NOW, updatedAt: NOW,
};
const stateWith = (point: PointOfSale): AppState => ({
  stores: [STORE], activeStoreId: "s1", products: [], categories: [], suppliers: [],
  purchases: [], customers: [], orders: [], expenses: [],
  points: [point], pointEntries: [], pointOperations: [], pointExhibitors: [],
});

let context: ReturnType<typeof useStore>;
function Probe() {
  context = useStore();
  return <span data-testid="points">{context.state.points.length}</span>;
}
async function mount() {
  render(<StoreProvider><Probe /></StoreProvider>);
  await waitFor(() => expect(screen.getByTestId("points").textContent).toBe("1"));
}

beforeEach(() => {
  hooks.user = { uid: "owner-1", role: "member", email: "owner@example.test" } as AppUser;
  hooks.load.mockReset().mockResolvedValue(stateWith(POINT));
  hooks.snapshot = null;
  hooks.subscribe.mockReset().mockImplementation((...args) => { hooks.snapshot = args[args.length - 1]; });
  hooks.commission.mockReset();
});

describe("updatePointCommission (#599): la sugerencia del punto", () => {
  it("aplica de inmediato el punto que guardó el adaptador, sin esperar otra recarga", async () => {
    const saved: PointOfSale = { ...POINT, commissionRate: 0.585, commissionRateDecimal: "0.585", updatedAt: "2026-11-21T12:00:05.000Z" };
    hooks.commission.mockResolvedValue(saved);
    await mount();

    await act(async () => {
      await context.updatePointCommission(POINT, { rate: 0.585, decimal: "0.585" });
    });

    // The adapter receives the point as the dialog opened it (its optimistic check).
    expect(hooks.commission).toHaveBeenCalledTimes(1);
    expect(hooks.commission).toHaveBeenCalledWith(POINT, { rate: 0.585, decimal: "0.585" });
    expect(context.state.points).toEqual([saved]);
  });

  it("un rechazo del adaptador deja el punto como estaba y llega a quien llamó", async () => {
    await mount();
    hooks.commission.mockRejectedValue(new Error("La comisión del punto cambió."));
    await expect(context.updatePointCommission(POINT, { rate: 0.1, decimal: "0.10" })).rejects.toThrow("La comisión del punto cambió.");
    expect(context.state.points).toEqual([POINT]);
  });

  it("sin sesión no se intenta guardar nada", async () => {
    await mount();
    // The session ends and the provider renders again (a listener update).
    hooks.user = null;
    await act(async () => { hooks.snapshot?.(stateWith(POINT)); });
    await expect(context.updatePointCommission(POINT, { rate: 0.1, decimal: "0.10" })).rejects.toThrow(/Inicia sesión/);
    expect(hooks.commission).not.toHaveBeenCalled();
  });
});
