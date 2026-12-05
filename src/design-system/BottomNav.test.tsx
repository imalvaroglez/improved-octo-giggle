// @vitest-environment jsdom
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BottomNav } from "./BottomNav";
import { THEMES } from "./theme/ThemeProvider";

const mocks = vi.hoisted(() => ({ navigate: vi.fn() }));
let scrollingElementDescriptor: PropertyDescriptor | undefined;
vi.mock("./navItems", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./navItems")>();
  return { ...actual, navigate: mocks.navigate };
});

beforeEach(() => {
  scrollingElementDescriptor = Object.getOwnPropertyDescriptor(document, "scrollingElement");
  Object.defineProperty(document, "scrollingElement", { configurable: true, value: { scrollTop: 620 } });
  mocks.navigate.mockClear();
});

afterEach(() => {
  if (scrollingElementDescriptor) Object.defineProperty(document, "scrollingElement", scrollingElementDescriptor);
  else Reflect.deleteProperty(document, "scrollingElement");
  vi.restoreAllMocks();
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

  it("los botones anuncian su menú sin apuntar a elementos desmontados", () => {
    render(<BottomNav active="inicio" storeType="inventory_tiered" />);
    const triggers = ["Ventas", "Inventario y catálogo", "Compras", "Más"].map((name) => screen.getByRole("button", { name }));
    for (const trigger of triggers) {
      expect(trigger).toHaveAttribute("aria-haspopup", "menu");
      expect(trigger).toHaveAttribute("aria-expanded", "false");
      expect(trigger).not.toHaveAttribute("aria-controls");
    }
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
      const button = screen.getByRole("button", { name: name === "Inventario" ? "Inventario y catálogo" : new RegExp(`^${name}$`) });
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

  it("Inicio activo cierra una hoja abierta y vuelve arriba sin navegar", () => {
    render(<BottomNav active="inicio" storeType="inventory_tiered" />);
    fireEvent.click(screen.getByRole("button", { name: "Ventas" }));
    expect(screen.getByRole("menu", { name: "Opciones de Ventas" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Inicio" }));

    expect(document.scrollingElement?.scrollTop).toBe(0);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(mocks.navigate).not.toHaveBeenCalled();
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
    expect(screen.getByRole("button", { name: "Inventario y catálogo" }).getAttribute("aria-current")).toBeNull();
  });

  it("repetir el destino activo vuelve al inicio sin cambiar la ruta", () => {
    render(<BottomNav active="inicio" storeType="inventory_tiered" />);

    fireEvent.click(screen.getByRole("button", { name: "Inicio" }));

    expect(document.scrollingElement?.scrollTop).toBe(0);
    expect(mocks.navigate).not.toHaveBeenCalled();
  });

  it("Inicio activo desde Ajustes de tienda vuelve arriba sin abandonar la captura", () => {
    render(<BottomNav active="tienda" storeType="inventory_tiered" />);
    const home = screen.getByRole("button", { name: "Inicio" });

    expect(home.getAttribute("aria-current")).toBe("page");
    fireEvent.click(home);

    expect(document.scrollingElement?.scrollTop).toBe(0);
    expect(mocks.navigate).not.toHaveBeenCalled();
  });

  it("Inicio navega desde pantallas auxiliares fuera de las secciones móviles", () => {
    render(<BottomNav active="productos_simulador_contribucion" storeType="inventory_tiered" />);
    const home = screen.getByRole("button", { name: "Inicio" });

    expect(home.getAttribute("aria-current")).toBeNull();
    fireEvent.click(home);

    expect(mocks.navigate).toHaveBeenCalledWith("/");
  });

  it("repetir un área activa vuelve arriba y conserva el acceso a sus páginas", () => {
    render(<BottomNav active="productos" storeType="inventory_tiered" />);

    const inventory = screen.getByRole("button", { name: "Inventario y catálogo" });
    fireEvent.click(inventory);

    expect(document.scrollingElement?.scrollTop).toBe(0);
    expect(inventory.getAttribute("aria-current")).toBe("page");
    expect(screen.getByRole("menuitem", { name: "Productos" })).toBeTruthy();
    expect(mocks.navigate).not.toHaveBeenCalled();
  });

  it("al abrir el menú mueve el foco a sus opciones y Esc lo devuelve al área", () => {
    render(<BottomNav active="productos" storeType="inventory_tiered" />);
    const inventory = screen.getByRole("button", { name: "Inventario y catálogo" });

    fireEvent.click(inventory);
    const products = screen.getByRole("menuitem", { name: "Productos" });
    expect(document.activeElement).toBe(products);
    fireEvent.keyDown(screen.getByRole("menu"), { key: "ArrowDown" });
    expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "Categorías" }));
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(inventory);
  });

  it("la opción activa del menú mantiene contraste con tokens en todos los temas", () => {
    render(<BottomNav active="productos" storeType="inventory_tiered" />);
    fireEvent.click(screen.getByRole("button", { name: "Inventario y catálogo" }));
    const activeItem = screen.getByRole("menuitem", { name: "Productos" });

    expect(activeItem.getAttribute("aria-current")).toBe("page");
    expect(activeItem.className).toContain("text-ink");
    expect(activeItem.className).not.toContain("text-terracotta");
    for (const theme of THEMES) {
      const luminance = (hex: string) => {
        const channels = hex.replace("#", "").match(/.{2}/g)!.map((byte) => parseInt(byte, 16) / 255);
        const linear = channels.map((value) => value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
        return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
      };
      const foreground = luminance(theme.vars["--ink"]);
      const background = luminance(theme.vars["--paper"]);
      expect((Math.max(foreground, background) + 0.05) / (Math.min(foreground, background) + 0.05)).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("expone el nombre completo de Inventario y estado activo no dependiente del color", () => {
    render(<BottomNav active="productos" storeType="inventory_tiered" />);

    const inventory = screen.getByRole("button", { name: "Inventario y catálogo" });
    expect(inventory.textContent).toContain("Inventario");
    expect(inventory.getAttribute("aria-current")).toBe("page");
    expect(inventory.className).toContain("text-ink");
    expect(inventory.querySelector("span.absolute")?.className).toContain("bg-ink");
    expect(inventory.className).toContain("focus-visible:outline-ink");
  });

  it("usa ink-soft completo para texto e iconos inactivos", () => {
    render(<BottomNav active="productos" storeType="inventory_tiered" />);

    const sales = screen.getByRole("button", { name: "Ventas" });
    expect(sales.className).toContain("text-ink-soft");
    expect(sales.className).not.toContain("text-ink-soft/55");
  });

  it("mantiene contraste AA de etiquetas e indicador en todos los temas", () => {
    const luminance = (hex: string) => {
      const channels = hex.replace("#", "").match(/.{2}/g)!.map((byte) => parseInt(byte, 16) / 255);
      const linear = channels.map((value) => value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
      return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
    };
    const ratio = (foreground: string, background: string) => {
      const [light, dark] = [luminance(foreground), luminance(background)].sort((a, b) => b - a);
      return (light + 0.05) / (dark + 0.05);
    };

    for (const theme of THEMES) {
      expect(ratio(theme.vars["--ink-soft"], theme.vars["--paper"]), `${theme.id} inactive label`).toBeGreaterThanOrEqual(4.5);
      expect(ratio(theme.vars["--ink"], theme.vars["--paper"]), `${theme.id} active label, icon, and focus`).toBeGreaterThanOrEqual(4.5);
    }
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

// #597: a page's sticky bar sits above the nav through this variable; a guessed
// height let the nav cover the bar's main action at 390 px (two-line labels).
describe("BottomNav altura medida (#597)", () => {
  it("publica su altura real, área segura incluida, en --bottom-nav-height de su contenedor", () => {
    let notify: (() => void) | null = null;
    const original = globalThis.ResizeObserver;
    class FakeResizeObserver {
      constructor(callback: () => void) {
        notify = callback;
      }
      observe() {}
      disconnect() {}
    }
    globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;
    const shell = document.createElement("div");
    document.body.appendChild(shell);
    try {
      const { unmount } = render(<BottomNav active="inicio" storeType="inventory_tiered" />, { container: shell });
      const nav = shell.querySelector("nav")!;
      expect(nav).not.toBeNull();
      expect(shell.style.getPropertyValue("--bottom-nav-height")).toBe("0px");
      vi.spyOn(nav, "getBoundingClientRect").mockReturnValue({ height: 91.5 } as DOMRect);
      notify!();
      expect(shell.style.getPropertyValue("--bottom-nav-height")).toBe("91.5px");
      unmount();
    } finally {
      globalThis.ResizeObserver = original;
      shell.remove();
    }
  });
});
