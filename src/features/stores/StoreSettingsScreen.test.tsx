// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { StoreSettingsScreen } from "./StoreSettingsScreen";
import { ToastProvider } from "../../design-system";
import { fixtureState } from "../../lib/testFixtures";
import type { AppUser } from "../../app/firebase/auth";

const mocks = vi.hoisted(() => ({
  user: null as AppUser | null,
  state: null as ReturnType<typeof fixtureState> | null,
  updateStore: vi.fn(),
  republishCatalog: vi.fn(),
}));

vi.mock("../../app/firebase/AuthProvider", () => ({
  AuthProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
  useAuth: () => ({
    user: mocks.user,
    authReady: true,
    enabled: false,
    error: null,
    signOut: async () => {},
  }),
}));
vi.mock("../../app/StoreProvider", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../app/StoreProvider")>();
  return {
    ...actual,
    useStore: () => ({
      state: mocks.state,
      updateStore: mocks.updateStore,
      deleteStore: vi.fn(),
      inviteMember: vi.fn(),
      removeMember: vi.fn(),
      transferStoreOwnership: vi.fn(),
      republishCatalog: mocks.republishCatalog,
      setActiveStore: vi.fn(),
    }),
  };
});

const superAdmin: AppUser = { uid: "uid_root", email: "admin@store.os", role: "super_admin" };

beforeEach(() => {
  localStorage.clear();
  mocks.user = superAdmin;
  mocks.state = fixtureState();
  mocks.updateStore.mockReset();
  mocks.updateStore.mockResolvedValue(undefined);
  mocks.republishCatalog.mockReset();
  mocks.republishCatalog.mockResolvedValue(undefined);
});

describe("mínimos de nivel: captura de decimales (#188)", () => {
  it("conserva el punto del mínimo de compra mientras se escribe, tecla por tecla", () => {
    render(<ToastProvider><StoreSettingsScreen storeId="store_olivia" /></ToastProvider>);
    const min = screen.getByLabelText(/Mínimo de compra/) as HTMLInputElement;
    for (const [typed, shown] of [
      ["1", "1"],
      ["12", "12"],
      ["12.", "12."],
      ["12.3", "12.3"],
      ["12.34", "12.34"],
    ] as const) {
      fireEvent.change(min, { target: { value: typed } });
      expect(min.value, `tras teclear "${typed}"`).toBe(shown);
    }
  });

  it("#373 revisión UX: guardar datos sin tocar el WhatsApp NO envía el campo (otra sesión no se revierte)", async () => {
    // La pestaña abrió cuando el WhatsApp era el viejo; otra sesión ya lo cambió.
    render(<ToastProvider><StoreSettingsScreen storeId="store_olivia" /></ToastProvider>);
    const nameInput = screen.getByLabelText("Nombre");
    fireEvent.change(nameInput, { target: { value: "Nuevo nombre" } });
    fireEvent.click(screen.getByRole("button", { name: "Guardar" }));
    await waitFor(() => expect(mocks.updateStore).toHaveBeenCalled());
    const patch = mocks.updateStore.mock.calls[0][0];
    expect(patch.name).toBe("Nuevo nombre");
    expect("whatsappPhone" in patch).toBe(false); // sin edición local, el campo NO viaja
  });

  it("#373 revisión UX r2: guardar SIN ningún cambio no escribe nada (ni siquiera updatedAt)", async () => {
    render(<ToastProvider><StoreSettingsScreen storeId="store_olivia" /></ToastProvider>);
    fireEvent.click(screen.getByRole("button", { name: "Guardar" }));
    await waitFor(() => expect(screen.getByText(/Sin cambios que guardar/)).toBeTruthy());
    expect(mocks.updateStore).not.toHaveBeenCalled();
  });

  it("#373 revisión UX: editar el WhatsApp SÍ lo envía", async () => {
    render(<ToastProvider><StoreSettingsScreen storeId="store_olivia" /></ToastProvider>);
    const whatsappInput = screen.getByPlaceholderText("52155...");
    fireEvent.change(whatsappInput, { target: { value: "5215587654321" } }); // distinto al vigente
    fireEvent.click(screen.getByRole("button", { name: "Guardar" }));
    await waitFor(() => expect(mocks.updateStore).toHaveBeenCalled());
    const patch = mocks.updateStore.mock.calls[0][0];
    expect(patch.whatsappPhone).toBe("5215587654321");
  });

  it("un mínimo con punto al guardar se registra como entero y la casilla lo refleja", async () => {
    render(<ToastProvider><StoreSettingsScreen storeId="store_olivia" /></ToastProvider>);
    const min = screen.getByLabelText(/Mínimo de compra/) as HTMLInputElement;
    fireEvent.change(min, { target: { value: "1000.50" } });
    fireEvent.click(screen.getByRole("button", { name: "Guardar niveles" }));
    await waitFor(() => expect(mocks.updateStore).toHaveBeenCalled());
    const tiers = mocks.updateStore.mock.calls[0][0].priceTiers;
    // Los mínimos siguen siendo enteros no negativos (regla F4): lo visible al
    // guardar es lo que se registra, sin convertir 1000.50 en 100050.
    expect(tiers[0].minAmount).toBe(1000);
    expect((screen.getByLabelText(/Mínimo de compra/) as HTMLInputElement).value).toBe("1000");
  });

  it("el mínimo de piezas no admite punto y no corrompe los dígitos", () => {
    render(<ToastProvider><StoreSettingsScreen storeId="store_olivia" /></ToastProvider>);
    const pieces = screen.getByLabelText(/Mínimo de piezas/) as HTMLInputElement;
    fireEvent.change(pieces, { target: { value: "5." } });
    expect(pieces.value).toBe("5");
    fireEvent.change(pieces, { target: { value: "53" } });
    expect(pieces.value).toBe("53");
  });

  it("borrar el mínimo guarda la ausencia de mínimo (undefined)", async () => {
    render(<ToastProvider><StoreSettingsScreen storeId="store_olivia" /></ToastProvider>);
    const min = screen.getByLabelText(/Mínimo de compra/) as HTMLInputElement;
    fireEvent.change(min, { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Guardar niveles" }));
    await waitFor(() => expect(mocks.updateStore).toHaveBeenCalled());
    const tiers = mocks.updateStore.mock.calls[0][0].priceTiers;
    expect(tiers[0].minAmount).toBeUndefined();
  });
});


// #547 — la republicación narra su etapa y cada clase de fallo dice SU causa.
describe("#547 tienda eliminada mientras está abierta", () => {
  it("no cambia la cantidad de hooks al desaparecer la tienda", () => {
    const state = fixtureState();
    mocks.state = state;
    const view = render(<ToastProvider><StoreSettingsScreen storeId="store_olivia" /></ToastProvider>);
    mocks.state = { ...state, stores: [] };
    expect(() => view.rerender(<ToastProvider><StoreSettingsScreen storeId="store_olivia" /></ToastProvider>)).not.toThrow();
    expect(screen.getByText("Tienda no encontrada.")).toBeTruthy();
  });
});

describe("Republicar catálogo: progreso y errores por causa (#547)", () => {
  it("muestra la etapa con conteo mientras publica y confirma al terminar", async () => {
    let reportProgress!: (stage: string, processed: number, total: number) => void;
    mocks.republishCatalog.mockImplementation(
      (_storeId: string, onProgress?: (stage: string, processed: number, total: number) => void) =>
        new Promise<void>((resolve) => {
          reportProgress = (stage: string, processed: number, total: number) => onProgress?.(stage, processed, total);
          setTimeout(resolve, 50);
        })
    );
    render(<ToastProvider><StoreSettingsScreen storeId="store_olivia" /></ToastProvider>);
    fireEvent.click(screen.getByRole("button", { name: "Republicar catálogo" }));
    reportProgress("detalles", 120, 300);
    expect(await screen.findByText(/Escribiendo fichas \(120\/300\)/)).toBeTruthy();
    await waitFor(() => expect(screen.getByText(/Catálogo publicado/)).toBeTruthy());
  });

  it("una ficha sobredimensionada dice cuál y que la versión anterior sigue publicada", async () => {
    const { PublicCatalogPieceTooLargeError } = await import("../../lib/publicCatalogSegments");
    mocks.republishCatalog.mockRejectedValue(new PublicCatalogPieceTooLargeError("aro-gigante", 1200000, 900000));
    render(<ToastProvider><StoreSettingsScreen storeId="store_olivia" /></ToastProvider>);
    fireEvent.click(screen.getByRole("button", { name: "Republicar catálogo" }));
    expect(await screen.findByText(/aro-gigante.*La versión anterior sigue publicada/i)).toBeTruthy();
  });

  it("un conflicto de origen y una verificación fallida se distinguen del error genérico", async () => {
    const { PublicCatalogConflictError, PublicCatalogVerifyError } = await import("../../lib/publicCatalogSegments");
    mocks.republishCatalog.mockRejectedValueOnce(new PublicCatalogConflictError(["pieza-1"]));
    render(<ToastProvider><StoreSettingsScreen storeId="store_olivia" /></ToastProvider>);
    fireEvent.click(screen.getByRole("button", { name: "Republicar catálogo" }));
    expect(await screen.findByText(/cambió mientras se publicaba.*nadie activó datos viejos/i)).toBeTruthy();

    mocks.republishCatalog.mockRejectedValueOnce(new PublicCatalogVerifyError("falta el segmento 2"));
    render(<ToastProvider><StoreSettingsScreen storeId="store_olivia" /></ToastProvider>);
    fireEvent.click(screen.getAllByRole("button", { name: "Republicar catálogo" }).slice(-1)[0]);
    expect(await screen.findByText(/La verificación de la publicación falló/i)).toBeTruthy();
  });
});
