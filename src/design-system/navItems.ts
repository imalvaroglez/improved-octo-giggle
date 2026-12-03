import { navigate } from "../lib/router";
import type { StoreType } from "../types";

// Nav tabs. "productos" is a parent whose default route IS the product list
// (no /productos/productos). Sub-routes keep their paths — bookmarks, shared
// links and deep-links never break.
export type Tab =
  | "inicio"
  | "productos"
  | "productos_categorias"
  | "productos_compras"
  | "productos_gastos"
  | "productos_empaques"
  | "productos_reglas"
  | "productos_estrategia"
  | "productos_cierre"
  | "productos_reparto"
  | "productos_simulador"
  | "productos_diagnostico"
  | "productos_simulador_contribucion"
  | "productos_ranking"
  | "ventas_puntos"
  | "pedidos"
  | "clientes"
  | "usuarios"
  | "tienda";

export type PlatformRole = "super_admin" | "member";

export type NavLeaf = { id: Tab; label: string; path: string };

/** A navigation AREA: a pure container — it expands, never navigates. */
export type NavArea = { id: string; label: string; shortLabel?: string; children: NavLeaf[] };

// #454 — single source of truth for admin navigation (contract PO 15-nov-2026).
// Exactly four areas, in this order, with these children and this copy.
// Group labels are NOT screens ("un contenedor no abre pantalla cajón de sastre").
// no dead links, no decorative "Próximamente".
const NAV_AREAS: NavArea[] = [
  {
    id: "ventas",
    label: "Ventas",
    // #582: the mobile bar's first-level label — one short line.
    shortLabel: "Ventas",
    children: [
      { id: "pedidos", label: "Pedidos", path: "/pedidos" },
      { id: "clientes", label: "Clientes", path: "/clientes" },
      // #524 extends the #454 contract: points of sale live under Ventas.
      { id: "ventas_puntos", label: "Puntos de venta", path: "/ventas/puntos" },
      { id: "productos_ranking", label: "Top emprendedoras", path: "/productos/ranking" },
    ],
  },
  {
    id: "catalogo",
    label: "Inventario y catálogo",
    shortLabel: "Inventario",
    children: [
      { id: "productos", label: "Productos", path: "/productos" },
      { id: "productos_categorias", label: "Categorías", path: "/productos/categorias" },
      { id: "productos_reglas", label: "Reglas de venta", path: "/productos/reglas" },
      { id: "productos_estrategia", label: "Estrategia de precios", path: "/productos/estrategia" },
    ],
  },
  {
    id: "abastecimiento",
    label: "Compras y abastecimiento",
    shortLabel: "Compras",
    children: [
      { id: "productos_compras", label: "Compras", path: "/productos/compras" },
      { id: "productos_empaques", label: "Empaques", path: "/productos/empaques" },
    ],
  },
  {
    id: "administracion",
    label: "Administración",
    shortLabel: "Más",
    children: [
      { id: "productos_gastos", label: "Gastos", path: "/productos/gastos" },
      { id: "productos_cierre", label: "Cierre mensual", path: "/productos/cierre" },
      { id: "productos_reparto", label: "Reparto de utilidades", path: "/productos/reparto" },
      // #459: the what-if simulator — its screen ships in this same PR; the
      // entry is reachable as its own task, never hidden inside another one.
      { id: "productos_simulador", label: "Simulador de reparto", path: "/productos/simulador" },
    ],
  },
];

const FLAT_BASE: NavLeaf[] = [{ id: "inicio", label: "Inicio", path: "/" }];

export type VisibleNav = { flat: NavLeaf[]; areas: NavArea[] };

/** The navigation for one store/role: flat leaves (Inicio, Usuarios for
 * super_admin) plus the four areas, capability-filtered. Empty areas are
 * dropped — no hollow containers. */
export function visibleNav(storeType: StoreType, userRole?: PlatformRole): VisibleNav {
  const tieredOnly = (leaf: NavLeaf) =>
    storeType === "inventory_tiered" ||
    (leaf.id !== "productos_compras" && leaf.id !== "productos_reglas" && leaf.id !== "productos_estrategia" && leaf.id !== "ventas_puntos");
  const areas = NAV_AREAS.map((area) => ({ ...area, children: area.children.filter(tieredOnly) })).filter(
    (area) => area.children.length > 0
  );
  const flat = [...FLAT_BASE, ...(userRole === "super_admin" ? ([{ id: "usuarios", label: "Usuarios", path: "/usuarios" }] as NavLeaf[]) : [])];
  return { flat, areas };
}

/** Which AREA holds this tab (null for flat/chrome tabs). Deep-links open it. */
export function areaIdForTab(tab: Tab): string | null {
  for (const area of NAV_AREAS) {
    if (area.children.some((leaf) => leaf.id === tab)) return area.id;
  }
  return null;
}

// ── #582: the compact mobile bar — at most five first-level destinations ─────
// («Inicio», «Ventas», «Inventario», «Compras», «Más»), iOS-style short
// labels, icon + one text line. «Más» gathers the Administración leaves and,
// only for super_admin, «Usuarios». Destinations, paths and permissions are
// EXACTLY visibleNav's — this is presentation, not a new IA.
export type MobileSection =
  | { id: "inicio"; kind: "home"; label: string; path: "/" }
  | { id: string; kind: "menu"; label: string; leaves: NavLeaf[] };

export function mobileSections(storeType: StoreType, userRole?: PlatformRole): MobileSection[] {
  const { areas } = visibleNav(storeType, userRole);
  const byId = new Map(areas.map((area) => [area.id, area]));
  type MenuSection = { id: string; kind: "menu"; label: string; leaves: NavLeaf[] };
  const menu = (id: string): MenuSection | null => {
    const area = byId.get(id);
    if (!area) return null; // capability-filtered out (e.g. Compras on-demand)
    return { id: area.id, kind: "menu", label: area.shortLabel ?? area.label, leaves: area.children };
  };
  const sections: MobileSection[] = [{ id: "inicio", kind: "home", label: "Inicio", path: "/" }];
  for (const id of ["ventas", "catalogo", "abastecimiento", "administracion"]) {
    const section = menu(id);
    if (id === "administracion") {
      // «Más» also carries Usuarios for super_admin (mobile never shows it
      // as its own column; the desktop sidebar keeps it flat).
      if (section) {
        if (userRole === "super_admin") {
          section.leaves = [...section.leaves, { id: "usuarios", label: "Usuarios", path: "/usuarios" }];
        }
        sections.push(section);
      } else if (userRole === "super_admin") {
        sections.push({ id: "mas", kind: "menu", label: "Más", leaves: [{ id: "usuarios", label: "Usuarios", path: "/usuarios" }] });
      }
    } else if (section) {
      sections.push(section);
    }
  }
  return sections;
}

/** Which mobile section holds this tab (null for screens outside the bar). */
export function mobileSectionIdForTab(tab: Tab): string | null {
  if (tab === "inicio") return "inicio";
  // Store settings intentionally uses the home tab as a scroll-to-top affordance.
  if (tab === "tienda") return "inicio";
  if (tab === "usuarios") return "administracion";
  return areaIdForTab(tab);
}

export { navigate };
