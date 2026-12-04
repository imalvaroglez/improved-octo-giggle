// @vitest-environment jsdom
// #253 — Empaques config screen: materials + per-level profiles persist via
// updateStore, and invalid drafts never leave the browser.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { PackagingScreen } from "./PackagingScreen";
import { ToastProvider } from "../../design-system";
import { fixtureState } from "../../lib/testFixtures";
import type { LooseExpense, Store } from "../../types";

const mocks = vi.hoisted(() => ({
  state: null as ReturnType<typeof fixtureState> | null,
  savePackaging: vi.fn(),
  draftOwnerId: "u1",
}));

vi.mock("../../app/StoreProvider", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../app/StoreProvider")>();
  return {
    ...actual,
    useStore: () => ({
      state: mocks.state,
      activeStore: mocks.state?.stores.find((s) => s.id === mocks.state?.activeStoreId) ?? null,
      savePackaging: mocks.savePackaging,
      draftOwnerId: mocks.draftOwnerId,
    }),
  };
});

function olivia(): Store {
  const store = { ...mocks.state!.stores[0] };
  store.priceTiers = [
    { id: "t_iconic", label: "Iconic", order: 1 },
    { id: "t_retail", label: "Regular", order: 2 },
  ];
  store.defaultTierId = "t_iconic";
  return store;
}

function supplyExpense(partial: Partial<LooseExpense>): LooseExpense {
  return {
    id: "exp_bolsas",
    storeId: "store_olivia",
    amount: 341,
    date: "2026-11-04",
    description: "Bolsas individuales para paquete",
    category: "supplies",
    supply: { quantityInitial: 600, consumptions: [] },
    createdAt: "2026-11-04T12:00:00.000Z",
    updatedAt: "2026-11-04T12:00:00.000Z",
    ...partial,
  };
}

beforeEach(() => {
  const entries = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => entries.set(key, String(value)),
    removeItem: (key: string) => entries.delete(key),
    clear: () => entries.clear(),
  });
  localStorage.clear();
  window.history.replaceState({}, "", "/productos/empaques");
  mocks.state = fixtureState();
  mocks.savePackaging.mockReset();
  mocks.savePackaging.mockResolvedValue(undefined);
});

afterEach(() => vi.unstubAllGlobals());

describe("PackagingScreen (#253)", () => {
  it("usa un suministro existente, estima $0.57 por pieza y configura varios niveles de una vez", async () => {
    const store = olivia();
    store.priceTiers = [
      { id: "t_retail", label: "Regular", order: 1 },
      { id: "t_girly", label: "Girly", order: 2 },
      { id: "t_iconic", label: "Iconic", order: 3 },
    ];
    store.defaultTierId = "t_retail";
    mocks.state!.stores[0] = store;
    mocks.state!.expenses.push(supplyExpense({}));
    window.history.replaceState({}, "", "/productos/empaques?categoria=store_olivia__anillos");
    render(<ToastProvider><PackagingScreen /></ToastProvider>);

    fireEvent.click(screen.getAllByRole("button", { name: "Usar suministro" })[0]);
    fireEvent.change(screen.getByLabelText("Suministro"), { target: { value: "exp_bolsas" } });
    expect(screen.getByText((_, element) => element?.tagName === "P" && /600 disponibles · compra \$341\.00 · aprox\. \$0\.57\/u/.test(element.textContent ?? ""))).toBeTruthy();
    fireEvent.click(screen.getByLabelText("Por pieza · Regular"));
    fireEvent.click(screen.getByLabelText("Por pieza · Girly"));
    expect((screen.getByLabelText("Por pieza · Iconic") as HTMLInputElement).checked).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Agregar a empaques" }));
    fireEvent.click(screen.getByRole("button", { name: "Guardar empaques" }));
    await screen.findByText("Empaques guardados.");
    expect(screen.getByText("Sin cambios").closest("button")).toBeDisabled();

    const saved = mocks.savePackaging.mock.calls[0][0] as {
      materials: Array<{ id: string; name: string; estimatedCost: number; supplyExpenseId: string }>;
      byTier: Record<string, { perPiece: Array<{ materialId: string; units: number }>; perOrder: unknown[] }>;
    };
    expect(saved.materials).toEqual([{
      id: expect.any(String),
      name: "Bolsas individuales para paquete",
      estimatedCost: 0.57,
      supplyExpenseId: "exp_bolsas",
    }]);
    expect(saved.byTier.t_retail.perPiece).toEqual([{ materialId: saved.materials[0].id, units: 1 }]);
    expect(saved.byTier.t_girly.perPiece).toEqual([{ materialId: saved.materials[0].id, units: 1 }]);
    expect(saved.byTier.t_iconic).toBeUndefined();
    expect(mocks.state!.expenses).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Volver a Estrategia de precios" }));
    expect(window.location.pathname).toBe("/productos/estrategia");
    expect(window.location.search).toBe("?categoria=store_olivia__anillos&revisar=empaques");
  });

  it("muestra el regreso a estrategia desde que llega con categoría, y una matriz compacta por nivel", () => {
    const store = olivia();
    store.priceTiers = [
      { id: "t_retail", label: "Regular", order: 1 },
      { id: "t_girly", label: "Girly", order: 2 },
      { id: "t_iconic", label: "Iconic", order: 3 },
    ];
    mocks.state!.stores[0] = store;
    mocks.state!.expenses.push(supplyExpense({}));
    window.history.replaceState({}, "", "/productos/empaques?categoria=store_olivia__anillos");
    render(<ToastProvider><PackagingScreen /></ToastProvider>);

    expect(screen.getByRole("button", { name: "Volver a Estrategia de precios" })).toBeTruthy();
    fireEvent.click(screen.getAllByRole("button", { name: "Usar suministro" })[0]);
    fireEvent.change(screen.getByLabelText("Suministro"), { target: { value: "exp_bolsas" } });
    const dialog = screen.getByRole("dialog", { name: "Usar suministro" });
    expect(dialog.textContent).toContain("Nivel");
    expect([...dialog.querySelectorAll("div")].some((node) => node.className.includes("grid-cols-[minmax(5.5rem"))).toBe(true);
    for (const level of ["Regular", "Girly", "Iconic"]) {
      expect(screen.getByLabelText(`Por pieza · ${level}`)).toBeTruthy();
      expect(screen.getByLabelText(`Por pedido · ${level}`)).toBeTruthy();
    }
    expect(screen.getByRole("button", { name: "Agregar a empaques" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Cancelar" })).toBeTruthy();
  });

  it("pone Usar suministro junto al estado vacío de materiales", () => {
    mocks.state!.expenses.push(supplyExpense({}));
    render(<ToastProvider><PackagingScreen /></ToastProvider>);
    const emptyState = screen.getByText(/Elige un suministro ya registrado/).parentElement!;
    expect(emptyState.querySelector('button')).toHaveTextContent("Usar suministro");
  });

  it("reutiliza el material ya vinculado al suministro y conserva su perfil", async () => {
    mocks.state!.stores[0] = {
      ...olivia(),
      packaging: {
        materials: [{ id: "mat_bolsa", name: "Bolsa transparente", estimatedCost: 0.57, supplyExpenseId: "exp_bolsas" }],
        byTier: { t_retail: { perPiece: [{ materialId: "mat_bolsa", units: 1 }], perOrder: [] } },
      },
    };
    mocks.state!.expenses.push(supplyExpense({}));
    render(<ToastProvider><PackagingScreen /></ToastProvider>);

    fireEvent.click(screen.getByRole("button", { name: "Usar suministro" }));
    fireEvent.change(screen.getByLabelText("Suministro"), { target: { value: "exp_bolsas" } });
    expect(screen.getByText(/ya usa el material «Bolsa transparente»/i)).toBeTruthy();
    fireEvent.click(screen.getByLabelText("Por pieza · Iconic"));
    fireEvent.click(screen.getByRole("button", { name: "Agregar a empaques" }));
    fireEvent.click(screen.getByRole("button", { name: "Guardar empaques" }));
    await screen.findByText("Empaques guardados.");

    const saved = mocks.savePackaging.mock.calls[0][0] as {
      materials: Array<Record<string, unknown>>;
      byTier: Record<string, unknown>;
    };
    expect(saved.materials).toHaveLength(1);
    expect(saved.materials[0]).toMatchObject({ id: "mat_bolsa", supplyExpenseId: "exp_bolsas" });
    expect(saved.byTier.t_retail).toEqual({ perPiece: [{ materialId: "mat_bolsa", units: 1 }], perOrder: [] });
    expect(saved.byTier.t_iconic).toEqual({ perPiece: [{ materialId: "mat_bolsa", units: 1 }], perOrder: [] });
  });

  it("ofrece vincular explícitamente el suministro a un material del mismo nombre", async () => {
    mocks.state!.stores[0] = {
      ...olivia(),
      packaging: { materials: [{ id: "mat_bolsa", name: "Bolsas individuales para paquete" }], byTier: {} },
    };
    mocks.state!.expenses.push(supplyExpense({}));
    render(<ToastProvider><PackagingScreen /></ToastProvider>);

    fireEvent.click(screen.getByRole("button", { name: "Usar suministro" }));
    fireEvent.change(screen.getByLabelText("Suministro"), { target: { value: "exp_bolsas" } });
    expect(screen.getByText(/ya existe un material llamado/i)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Vincular a material existente" }));
    fireEvent.click(screen.getByRole("button", { name: "Vincular lote" }));
    fireEvent.click(screen.getByRole("button", { name: "Guardar empaques" }));
    await screen.findByText("Empaques guardados.");

    const saved = mocks.savePackaging.mock.calls[0][0] as { materials: Array<Record<string, unknown>> };
    expect(saved.materials).toHaveLength(1);
    expect(saved.materials[0]).toMatchObject({
      id: "mat_bolsa",
      name: "Bolsas individuales para paquete",
      estimatedCost: 0.57,
      supplyExpenseId: "exp_bolsas",
    });
  });

  it("cambiar de lote conserva identidad y perfiles y actualiza solo un estimado derivado", async () => {
    mocks.state!.stores[0] = {
      ...olivia(),
      packaging: {
        materials: [{ id: "mat_bolsa", name: "Bolsa transparente", estimatedCost: 0.57, supplyExpenseId: "exp_viejo" }],
        byTier: { t_iconic: { perPiece: [{ materialId: "mat_bolsa", units: 2 }], perOrder: [] } },
      },
    };
    mocks.state!.expenses.push(
      supplyExpense({ id: "exp_viejo", amount: 341, description: "Lote anterior" }),
      supplyExpense({ id: "exp_nuevo", amount: 420, description: "Lote nuevo" }),
    );
    render(<ToastProvider><PackagingScreen /></ToastProvider>);

    fireEvent.click(screen.getByRole("button", { name: "Cambiar lote" }));
    fireEvent.change(screen.getByLabelText("Suministro"), { target: { value: "exp_nuevo" } });
    fireEvent.click(screen.getByRole("button", { name: "Vincular lote" }));
    fireEvent.click(screen.getByRole("button", { name: "Guardar empaques" }));
    await screen.findByText("Empaques guardados.");

    const saved = mocks.savePackaging.mock.calls[0][0] as {
      materials: Array<Record<string, unknown>>;
      byTier: Record<string, unknown>;
    };
    expect(saved.materials).toEqual([{
      id: "mat_bolsa",
      name: "Bolsa transparente",
      estimatedCost: 0.7,
      supplyExpenseId: "exp_nuevo",
    }]);
    expect(saved.byTier.t_iconic).toEqual({ perPiece: [{ materialId: "mat_bolsa", units: 2 }], perOrder: [] });
    expect(mocks.state!.expenses).toHaveLength(2);
  });

  it("conserva el costo manual al cambiar de lote y lo marca como ajuste", async () => {
    mocks.state!.stores[0] = {
      ...olivia(),
      packaging: { materials: [{ id: "mat_bolsa", name: "Bolsa transparente", estimatedCost: 0.6, supplyExpenseId: "exp_viejo" }], byTier: {} },
    };
    mocks.state!.expenses.push(
      supplyExpense({ id: "exp_viejo", amount: 341, description: "Lote anterior" }),
      supplyExpense({ id: "exp_nuevo", amount: 420, description: "Lote nuevo" }),
    );
    render(<ToastProvider><PackagingScreen /></ToastProvider>);

    fireEvent.click(screen.getByRole("button", { name: "Cambiar lote" }));
    fireEvent.change(screen.getByLabelText("Suministro"), { target: { value: "exp_nuevo" } });
    expect(screen.getAllByText((_, element) => element?.tagName === "P" && /ajustado manualmente/.test(element.textContent ?? ""))).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: "Vincular lote" }));
    fireEvent.click(screen.getByRole("button", { name: "Guardar empaques" }));
    await screen.findByText("Empaques guardados.");

    const saved = mocks.savePackaging.mock.calls[0][0] as { materials: Array<Record<string, unknown>> };
    expect(saved.materials[0]).toMatchObject({ id: "mat_bolsa", estimatedCost: 0.6, supplyExpenseId: "exp_nuevo" });
  });

  it("agrega un material con costo y lo vincula a un suministro", async () => {
    mocks.state!.stores[0] = olivia();
    render(<ToastProvider><PackagingScreen /></ToastProvider>);
    fireEvent.click(screen.getByRole("button", { name: "+ Agregar" }));
    fireEvent.change(screen.getByLabelText("Nombre"), { target: { value: "Bolsa transparente" } });
    fireEvent.change(screen.getByLabelText(/Costo estimado por unidad/), { target: { value: "0.50" } });
    fireEvent.click(screen.getByRole("button", { name: "Guardar" }));
    expect(screen.getByText("Bolsa transparente")).toBeTruthy();
    expect(screen.getByText(/0\.5/)).toBeTruthy();
  });

  it("muestra el material recién creado en el selector y restaura el borrador al volver", () => {
    mocks.state!.stores[0] = olivia();
    const first = render(<ToastProvider><PackagingScreen /></ToastProvider>);
    fireEvent.click(screen.getByRole("button", { name: "+ Agregar" }));
    fireEvent.change(screen.getByLabelText("Nombre"), { target: { value: "Moño de pedido" } });
    fireEvent.click(screen.getByRole("button", { name: "Guardar" }));
    fireEvent.click(screen.getAllByRole("button", { name: "+ Material por pedido" })[0]);

    const materialSelect = screen.getAllByLabelText("Material")[0] as HTMLSelectElement;
    expect([...materialSelect.options].some((option) => option.textContent === "Moño de pedido")).toBe(true);
    expect(screen.getByText(/Borrador guardado en este dispositivo/)).toBeTruthy();
    const key = `store-os:packaging-draft:${mocks.draftOwnerId}:${mocks.state!.activeStoreId}`;
    expect(JSON.parse(localStorage.getItem(key) ?? "null").draft.materials[0].name).toBe("Moño de pedido");

    first.unmount();
    render(<ToastProvider><PackagingScreen /></ToastProvider>);
    expect(screen.getAllByText("Moño de pedido")).toHaveLength(2);
    expect((screen.getByLabelText("Material") as HTMLSelectElement).value).toBeTruthy();
    expect(screen.getByRole("button", { name: "Guardar empaques" })).toBeEnabled();
  });

  it("guarda el perfil por nivel: material por pieza y por pedido", async () => {
    mocks.state!.stores[0] = olivia();
    render(<ToastProvider><PackagingScreen /></ToastProvider>);
    // Material primero
    fireEvent.click(screen.getByRole("button", { name: "+ Agregar" }));
    fireEvent.change(screen.getByLabelText("Nombre"), { target: { value: "Moño" } });
    fireEvent.click(screen.getByRole("button", { name: "Guardar" }));
    // Perfil del nivel Iconic (primer tier por orden)
    fireEvent.click(screen.getAllByRole("button", { name: "+ Material por pieza" })[0]);
    fireEvent.click(screen.getAllByRole("button", { name: "+ Material por pedido" })[0]);
    fireEvent.click(screen.getByRole("button", { name: "Guardar empaques" }));
    await screen.findByText("Empaques guardados.");
    expect(mocks.savePackaging).toHaveBeenCalledTimes(1);
    const saved = mocks.savePackaging.mock.calls[0][0] as { materials: unknown[]; byTier: Record<string, unknown> };
    expect(saved.materials).toHaveLength(1);
    expect(saved.byTier["t_iconic"]).toEqual({
      perPiece: [{ materialId: expect.any(String), units: 1 }],
      perOrder: [{ materialId: expect.any(String), units: 1 }],
    });
  });

  it("rechaza guardar con unidades inválidas (0) y no llama a updateStore", async () => {
    mocks.state!.stores[0] = olivia();
    render(<ToastProvider><PackagingScreen /></ToastProvider>);
    fireEvent.click(screen.getByRole("button", { name: "+ Agregar" }));
    fireEvent.change(screen.getByLabelText("Nombre"), { target: { value: "Bolsa" } });
    fireEvent.click(screen.getByRole("button", { name: "Guardar" }));
    fireEvent.click(screen.getAllByRole("button", { name: "+ Material por pieza" })[0]);
    const units = screen.getByLabelText(/Unidades/) as HTMLInputElement;
    fireEvent.change(units, { target: { value: "0" } });
    fireEvent.click(screen.getByRole("button", { name: "Guardar empaques" }));
    expect(await screen.findByText(/enteras y al menos 1/)).toBeTruthy();
    expect(mocks.savePackaging).not.toHaveBeenCalled();
  });

  it("no elimina un material referenciado por un perfil", async () => {
    mocks.state!.stores[0] = {
      ...olivia(),
      packaging: {
        materials: [{ id: "m1", name: "Bolsa", estimatedCost: 0.5 }],
        byTier: { t_iconic: { perPiece: [{ materialId: "m1", units: 1 }], perOrder: [] } },
      },
    };
    render(<ToastProvider><PackagingScreen /></ToastProvider>);
    fireEvent.click(screen.getByRole("button", { name: "Eliminar" }));
    expect(await screen.findByText(/usado en perfiles/)).toBeTruthy();
    expect(screen.getAllByText("Bolsa").length).toBeGreaterThan(0);
  });

  it("el costo estimado no admite tercer decimal (0.001 → 0.00)", () => {
    mocks.state!.stores[0] = olivia();
    render(<ToastProvider><PackagingScreen /></ToastProvider>);
    fireEvent.click(screen.getByRole("button", { name: "+ Agregar" }));
    const cost = screen.getByLabelText(/Costo estimado por unidad/) as HTMLInputElement;
    fireEvent.change(cost, { target: { value: "0.001" } });
    expect(cost.value).toBe("0.00");
  });
});
