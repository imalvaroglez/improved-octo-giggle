import { describe, expect, it } from "vitest";
import { areaIdForTab, mobileSectionIdForTab, mobileSections, visibleNav } from "./navItems";

// #454 — contrato EXACTO de arquitectura de información (PO, 15-nov-2026):
// cuatro áreas con hijos, orden y copy fijos; Gastos deja de ser cajón de sastre.

describe("#454 áreas de navegación", () => {
  it("cuatro áreas exactas — hijos, orden y textos del contrato (tienda por niveles, member)", () => {
    const nav = visibleNav("inventory_tiered", "member");
    expect(nav.areas.map((a) => a.label)).toEqual([
      "Ventas",
      "Inventario y catálogo",
      "Compras y abastecimiento",
      "Administración",
    ]);
    // #524 extiende el contrato #454: Puntos de venta bajo Ventas.
    expect(nav.areas[0].children.map((c) => c.label)).toEqual(["Pedidos", "Clientes", "Puntos de venta", "Top emprendedoras"]);
    expect(nav.areas[1].children.map((c) => c.label)).toEqual([
      "Productos",
      "Categorías",
      "Reglas de venta",
      "Estrategia de precios",
    ]);
    expect(nav.areas[2].children.map((c) => c.label)).toEqual(["Compras", "Empaques"]);
    expect(nav.areas[3].children.map((c) => c.label)).toEqual(["Gastos", "Cierre mensual", "Reparto de utilidades", "Simulador de reparto"]); // #459: hoja propia en Administración
    // Inicio y Opciones viven FUERA de los grupos.
    expect(nav.flat.map((f) => f.label)).toEqual(["Inicio"]);
  });

  it("las hojas conservan sus rutas vigentes (compatibilidad de bookmarks y enlaces)", () => {
    const nav = visibleNav("inventory_tiered", "member");
    const paths = nav.areas.flatMap((a) => a.children.map((c) => c.path));
    expect(paths).toEqual([
      "/pedidos", "/clientes", "/ventas/puntos", "/productos/ranking",
      "/productos", "/productos/categorias", "/productos/reglas", "/productos/estrategia",
      "/productos/compras", "/productos/empaques",
      "/productos/gastos", "/productos/cierre", "/productos/reparto", "/productos/simulador",
    ]);
  });

  it("tienda bajo pedido: sin Compras/Reglas/Estrategia; un área vacía no se renderiza", () => {
    const nav = visibleNav("on_demand", "member");
    expect(nav.areas.map((a) => a.label)).toEqual(["Ventas", "Inventario y catálogo", "Compras y abastecimiento", "Administración"]);
    expect(nav.areas[1].children.map((c) => c.label)).toEqual(["Productos", "Categorías"]);
    expect(nav.areas[2].children.map((c) => c.label)).toEqual(["Empaques"]);
  });

  it("Gastos ya no aloja funciones ajenas: su área no contiene cierre, reparto ajeno, ranking ni compras", () => {
    const nav = visibleNav("inventory_tiered", "member");
    const admin = nav.areas.find((a) => a.label === "Administración")!;
    // Cierre mensual y Reparto de utilidades SÍ viven aquí (son administración);
    // ranking y compras ya no.
    expect(admin.children.map((c) => c.id)).toEqual(["productos_gastos", "productos_cierre", "productos_reparto", "productos_simulador"]);
  });

  it("área activa por tab — deep-links abren el grupo correcto", () => {
    expect(areaIdForTab("pedidos")).toBe("ventas");
    expect(areaIdForTab("clientes")).toBe("ventas");
    expect(areaIdForTab("productos_ranking")).toBe("ventas");
    expect(areaIdForTab("productos")).toBe("catalogo");
    expect(areaIdForTab("productos_categorias")).toBe("catalogo");
    expect(areaIdForTab("productos_reglas")).toBe("catalogo");
    expect(areaIdForTab("productos_estrategia")).toBe("catalogo");
    expect(areaIdForTab("productos_compras")).toBe("abastecimiento");
    expect(areaIdForTab("productos_empaques")).toBe("abastecimiento");
    expect(areaIdForTab("productos_gastos")).toBe("administracion");
    expect(areaIdForTab("productos_cierre")).toBe("administracion");
    expect(areaIdForTab("productos_reparto")).toBe("administracion");
    expect(areaIdForTab("inicio")).toBeNull();
    expect(areaIdForTab("tienda")).toBeNull();
  });

  it("Usuarios solo a super_admin (ítem plano, fuera de las cuatro áreas)", () => {
    expect(visibleNav("inventory_tiered", "super_admin").flat.some((f) => f.id === "usuarios")).toBe(true);
    expect(visibleNav("on_demand", "super_admin").flat.some((f) => f.id === "usuarios")).toBe(true);
    expect(visibleNav("inventory_tiered", "member").flat.some((f) => f.id === "usuarios")).toBe(false);
    expect(visibleNav("inventory_tiered").flat.some((f) => f.id === "usuarios")).toBe(false);
  });
});

// ── #582: mobile first-level destinations (compact bar contract) ────────────
describe("mobileSections (#582): barra móvil de cinco destinos", () => {
  it("tienda con inventario: Inicio, Ventas, Inventario, Compras y Más (en ese orden)", () => {
    const sections = mobileSections("inventory_tiered");
    expect(sections.map((s) => s.label)).toEqual(["Inicio", "Ventas", "Inventario", "Compras", "Más"]);
    // Inicio navigates; every other destination opens its leaves in ≤2 taps.
    expect(sections[0]).toMatchObject({ kind: "home", path: "/" });
    const ventas = sections[1]!;
    if (ventas.kind !== "menu") throw new Error("ventas debe ser menú");
    expect(ventas.leaves.map((l) => l.label)).toContain("Puntos de venta");
    const compras = sections[3]!;
    if (compras.kind !== "menu") throw new Error("compras debe ser menú");
    expect(compras.leaves.map((l) => l.label)).toEqual(["Compras", "Empaques"]);
    const mas = sections[4]!;
    if (mas.kind !== "menu") throw new Error("más debe ser menú");
    expect(mas.leaves.map((l) => l.label)).toEqual(["Gastos", "Cierre mensual", "Reparto de utilidades", "Simulador de reparto"]);
  });

  it("tienda bajo pedido: mismas opciones que hoy (sin Puntos/Reglas/Estrategia; Empaques mantiene Compras)", () => {
    const sections = mobileSections("on_demand");
    expect(sections.map((s) => s.label)).toEqual(["Inicio", "Ventas", "Inventario", "Compras", "Más"]);
    const ventas = sections[1]!;
    if (ventas.kind !== "menu") throw new Error("ventas debe ser menú");
    expect(ventas.leaves.map((l) => l.id)).not.toContain("ventas_puntos");
    const inventario = sections[2]!;
    if (inventario.kind !== "menu") throw new Error("inventario debe ser menú");
    expect(inventario.leaves.map((l) => l.id)).toEqual(["productos", "productos_categorias"]);
    const compras = sections[3]!;
    if (compras.kind !== "menu") throw new Error("compras debe ser menú");
    expect(compras.leaves.map((l) => l.id)).toEqual(["productos_empaques"]);
  });

  it("«Más» reúne la administración y, sólo para super_admin, Usuarios", () => {
    const member = mobileSections("inventory_tiered");
    const masMember = member[4]!;
    if (masMember.kind !== "menu") throw new Error("más debe ser menú");
    expect(masMember.leaves.some((l) => l.id === "usuarios")).toBe(false);

    const admin = mobileSections("inventory_tiered", "super_admin");
    const masAdmin = admin[4]!;
    if (masAdmin.kind !== "menu") throw new Error("más debe ser menú");
    expect(masAdmin.leaves.map((l) => l.id)).toEqual([
      "productos_gastos",
      "productos_cierre",
      "productos_reparto",
      "productos_simulador",
      "usuarios",
    ]);
  });

  it("cada hoja de la barra es alcanzable y la sección activa se deriva del tab", () => {
    const sections = mobileSections("inventory_tiered", "super_admin");
    // All leaves across sections are the SAME set visibleNav exposes for
    // mobile-reachable destinations (flat Usuarios + area children).
    const leafIds = sections.flatMap((s) => (s.kind === "menu" ? s.leaves.map((l) => l.id) : []));
    const nav = visibleNav("inventory_tiered", "super_admin");
    const expected = [...nav.areas.flatMap((a) => a.children.map((c) => c.id)), "usuarios"].sort();
    expect([...leafIds].sort()).toEqual(expected);
    expect(mobileSectionIdForTab("ventas_puntos")).toBe("ventas");
    expect(mobileSectionIdForTab("productos_estrategia")).toBe("catalogo");
    expect(mobileSectionIdForTab("productos_compras")).toBe("abastecimiento");
    expect(mobileSectionIdForTab("productos_cierre")).toBe("administracion");
    expect(mobileSectionIdForTab("usuarios")).toBe("administracion");
    expect(mobileSectionIdForTab("inicio")).toBe("inicio");
    expect(mobileSectionIdForTab("tienda")).toBe("inicio");
    expect(mobileSectionIdForTab("productos_diagnostico")).toBeNull();
    expect(mobileSectionIdForTab("productos_simulador_contribucion")).toBeNull();
  });
});
