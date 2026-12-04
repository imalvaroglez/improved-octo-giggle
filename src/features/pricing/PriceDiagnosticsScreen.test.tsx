// @vitest-environment jsdom
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, beforeEach, vi } from "vitest";
import { ToastProvider } from "../../design-system";
import { PriceDiagnosticsScreen } from "./PriceDiagnosticsScreen";
import type { Category, Product } from "../../types";

const mocks = vi.hoisted(() => ({
  state: {
    products: [] as Product[],
    categories: [] as Category[],
  },
  activeStore: { id: "s1", name: "Olivia", type: "inventory_tiered", priceTiers: [
    { id: "t_retail", label: "Regular", order: 0 },
    { id: "t_girly", label: "Girly", order: 1 },
  ] },
}));
vi.mock("../../app/StoreProvider", () => ({ useStore: () => ({ state: mocks.state, activeStore: mocks.activeStore }) }));

const NOW = "2026-11-14T10:00:00.000Z";
const design = (id: string, cost: number | undefined, price: number): Product =>
  ({ id, storeId: "s1", name: id, category: "other", categoryIds: ["c1"], isPublic: true, status: "published",
     ...(cost != null ? { cost } : {}), prices: { t_retail: price }, quantityOnHand: 2, createdAt: NOW, updatedAt: NOW }) as unknown as Product;

beforeEach(() => {
  mocks.state.categories = [{ id: "c1", storeId: "s1", name: "Anillos", slug: "anillos", active: true, sortOrder: 1, createdAt: NOW, updatedAt: NOW } as Category];
  // p8 at $400 is the NAMED outlier (boxplot fences) — the median stays $130.
  mocks.state.products = Array.from({ length: 9 }, (_, i) => design(`p${i}`, 20, i === 8 ? 400 : 90 + i * 10));
});

describe("PriceDiagnosticsScreen (#335)", () => {
  it("muestra mediana, IQR, muestra y método; sin etiquetas de juicio", () => {
    render(<ToastProvider><PriceDiagnosticsScreen /></ToastProvider>);
    expect(screen.getByText(/9 piezas con precio/)).toBeTruthy();
    expect(screen.getByText(/método mediana · IQR/)).toBeTruthy();
    // Lenguaje llano (revisión UX): la cifra de la mediana sigue visible.
    expect(screen.getByText(/La mitad de las piezas cuesta menos de/)).toBeTruthy();
    expect(screen.getByText(/\$130\.00/)).toBeTruthy();
    // Atípicos nombrados y costos (contrato #335 / revisión UX).
    expect(screen.getByText(/alejad/)).toBeTruthy();
    expect(screen.getByText(/Costos \(/)).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/malo|subvaluado|oportunidad/);
  });

  it("evidencia insuficiente con menos de 3 piezas con precio", () => {
    mocks.state.products = [design("solo", 20, 100)];
    render(<ToastProvider><PriceDiagnosticsScreen /></ToastProvider>);
    expect(screen.getByText(/Evidencia insuficiente/)).toBeTruthy();
  });

  it("explica en lenguaje cotidiano que aún no puede analizar por periodo", () => {
    render(<ToastProvider><PriceDiagnosticsScreen /></ToastProvider>);
    expect(screen.getByText(/estará disponible cuando se registren esas fechas/i)).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/#333|fecha efectiva/i);
  });

  it("el nivel se elige y la categoría filtra sin mezclar muestras", () => {
    render(<ToastProvider><PriceDiagnosticsScreen /></ToastProvider>);
    fireEvent.change(screen.getByLabelText("Categoría"), { target: { value: "c1" } });
    expect(screen.getByText(/9 piezas con precio de 9/)).toBeTruthy();
  });
});
