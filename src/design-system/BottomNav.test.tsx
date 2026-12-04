// @vitest-environment jsdom
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { BottomNav } from "./BottomNav";

const mocks = vi.hoisted(() => ({ navigate: vi.fn() }));
vi.mock("./navItems", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./navItems")>();
  return { ...actual, navigate: mocks.navigate };
});

// #325: the mobile nav's ▾ toggle — behavior and the right-anchored 44×44 hit
// area (a centered box overlapped the neighboring tab at 390px; right-anchored
// it stays inside its own tab).
describe("BottomNav áreas (#454 / #325)", () => {
  it("un botón por área alterna el menú hacia arriba sin navegar", () => {
    render(<BottomNav active="pedidos" storeType="inventory_tiered" />);
    const ventas = screen.getByRole("button", { name: "Ventas" });
    expect(ventas.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(ventas);
    expect(ventas.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("menu")).toBeTruthy();
    expect(mocks.navigate).not.toHaveBeenCalled();
    fireEvent.click(ventas);
    expect(ventas.getAttribute("aria-expanded")).toBe("false");
  });

  it("el destino se alcanza tocando el área y luego la hoja (≤2 interacciones)", () => {
    render(<BottomNav active="inicio" storeType="inventory_tiered" />);
    fireEvent.click(screen.getByRole("button", { name: "Más" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Cierre mensual" }));
    expect(mocks.navigate).toHaveBeenCalledWith("/productos/cierre");
  });

  it("sin chevrón separado: el botón del área ES el objetivo táctil (≥ altura de fila completa)", () => {
    // #325 eliminó un chevrón de 14px con área extendida; con un solo botón
    // por área, el objetivo es el propio botón (fila py-3) — no existe el
    // control diminuto que invadía vecinos.
    render(<BottomNav active="inicio" storeType="inventory_tiered" />);
    expect(screen.queryByRole("button", { name: "Expandir" })).toBeNull();
    const mas = screen.getByRole("button", { name: "Más" });
    expect(mas.className).toContain("min-h-[3.25rem]");
  });
});

describe("#454 r2 — menú anclado a la barra (no a la pestaña)", () => {
  it("el menú abierto usa inset-x (ancho completo de la barra), jamás w-44 centrado en la pestaña", () => {
    render(<BottomNav active="inicio" storeType="inventory_tiered" />);
    fireEvent.click(screen.getByRole("button", { name: "Más" }));
    const menu = screen.getByRole("menu");
    expect(menu.className).toContain("inset-x-2");
    expect(menu.className).not.toContain("w-44");
    expect(menu.className).not.toContain("left-1/2");
  });
});

// ── #582: the compact five-destination bar ──────────────────────────────────
describe("BottomNav compacta (#582)", () => {
  it("cinco destinos de primer nivel con icono y etiqueta de una línea", () => {
    render(<BottomNav active="inicio" storeType="inventory_tiered" />);
    for (const name of ["Inicio", "Ventas", "Inventario", "Compras", "Más"]) {
      const button = screen.getByRole("button", { name: new RegExp(`^${name}$`) });
      expect(button.querySelector("svg")).toBeTruthy();
      const label = button.querySelector("span:last-child");
      expect(label?.textContent?.includes("\n")).toBeFalsy();
    }
    // Long area labels never reach the bar — only the short ones.
    expect(screen.queryByText("Inventario y catálogo")).toBeNull();
    expect(screen.queryByText("Compras y abastecimiento")).toBeNull();
    expect(screen.queryByText("Administración")).toBeNull();
  });

  it("Inicio navega directo; las secciones abren menú (≤2 interacciones)", () => {
    render(<BottomNav active="pedidos" storeType="inventory_tiered" />);
    fireEvent.click(screen.getByRole("button", { name: "Inicio" }));
    expect(mocks.navigate).toHaveBeenCalledWith("/");
    fireEvent.click(screen.getByRole("button", { name: "Ventas" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Puntos de venta" }));
    expect(mocks.navigate).toHaveBeenCalledWith("/ventas/puntos");
  });

  it("«Más» incluye Usuarios sólo para super_admin (nunca columna propia)", () => {
    const { unmount } = render(<BottomNav active="inicio" storeType="inventory_tiered" />);
    fireEvent.click(screen.getByRole("button", { name: "Más" }));
    expect(screen.queryByRole("menuitem", { name: "Usuarios" })).toBeNull();
    unmount();

    render(<BottomNav active="inicio" storeType="inventory_tiered" userRole="super_admin" />);
    // No sixth column for Usuarios on the bar itself.
    expect(screen.queryByRole("button", { name: "Usuarios" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Más" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Usuarios" }));
    expect(mocks.navigate).toHaveBeenCalledWith("/usuarios");
  });

  it("la sección activa se reconoce dentro de sus páginas (aria-current)", () => {
    render(<BottomNav active="ventas_puntos" storeType="inventory_tiered" />);
    expect(screen.getByRole("button", { name: "Ventas" }).getAttribute("aria-current")).toBe("page");
    expect(screen.getByRole("button", { name: "Inventario" }).getAttribute("aria-current")).toBeNull();
  });

  it("la barra mide su altura real y la publica para reservar el contenido", () => {
    render(<BottomNav active="inicio" storeType="inventory_tiered" />);
    // jsdom has no layout: the fallback writes the (0) measured height —
    // what matters is the CONTRACT: the variable is published on <html>.
    expect(document.documentElement.style.getPropertyValue("--bottom-nav-height")).not.toBe("");
  });

  it("Esc cierra el menú abierto (convive con diálogos del sistema de diseño)", () => {
    render(<BottomNav active="inicio" storeType="inventory_tiered" />);
    fireEvent.click(screen.getByRole("button", { name: "Compras" }));
    expect(screen.getByRole("menu")).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
  });
});
