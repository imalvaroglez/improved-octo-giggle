// Tiny route matching. A route is "/catalogo/:slug" -> compiled into a regex.
// ponytail: hand-rolled, no dependency. Covers admin (hash-less) + public catalog.

export type RouteName = "public_store" | "public_category" | "public_product" | "storefront_editor" | "admin";

export type RouteMatch =
  | { name: "public_store"; params: { slug: string } }
  | { name: "public_category"; params: { slug: string; categorySlug: string } }
  | { name: "public_product"; params: { slug: string; productSlug: string } }
  | { name: "storefront_editor"; params: { slug: string } }
  | { name: "admin"; params: { tab?: string; sub?: string; pointId?: string; orderId?: string } };

// Match a pathname against the public storefront routes, then the admin shell.
export function matchRoute(pathname: string): RouteMatch {
  const storefrontEditorMatch = pathname.match(/^\/catalogo\/([^/]+)\/editar\/?$/);
  if (storefrontEditorMatch) {
    return { name: "storefront_editor", params: { slug: decodeURIComponent(storefrontEditorMatch[1]) } };
  }
  const productMatch = pathname.match(/^\/catalogo\/([^/]+)\/producto\/([^/]+)\/?$/);
  if (productMatch) {
    return {
      name: "public_product",
      params: { slug: decodeURIComponent(productMatch[1]), productSlug: decodeURIComponent(productMatch[2]) },
    };
  }
  const categoryMatch = pathname.match(/^\/catalogo\/([^/]+)\/categoria\/([^/]+)\/?$/);
  if (categoryMatch) {
    return {
      name: "public_category",
      params: { slug: decodeURIComponent(categoryMatch[1]), categorySlug: decodeURIComponent(categoryMatch[2]) },
    };
  }
  const storeMatch = pathname.match(/^\/catalogo\/([^/]+)\/?$/);
  if (storeMatch) {
    return { name: "public_store", params: { slug: decodeURIComponent(storeMatch[1]) } };
  }
  const pointMatch = pathname.match(/^\/ventas\/puntos\/([^/]+)\/?$/);
  if (pointMatch) {
    try {
      return { name: "admin", params: { tab: "ventas", sub: "puntos", pointId: decodeURIComponent(pointMatch[1]) } };
    } catch {
      return { name: "admin", params: { tab: "ventas", sub: "puntos" } };
    }
  }
  // #668: read-only consultation of one order — /pedidos/:id/ver.
  const orderViewMatch = pathname.match(/^\/pedidos\/([^/]+)\/ver\/?$/);
  if (orderViewMatch) {
    return { name: "admin", params: { tab: "pedidos", sub: "ver", orderId: decodeURIComponent(orderViewMatch[1]) } };
  }
  // Admin shell. Capture an optional second segment so /productos/categorias
  // resolves (the productos parent expands into Categorías / Compras sub-routes).
  // Fallback after the public /catalogo/:slug family above.
  const adminMatch = pathname.match(/^\/?([a-z-]+)(?:\/([^/]+))?\/?$/);
  const tab = adminMatch?.[1] || "";
  const sub = adminMatch?.[2] || "";
  // Legacy URLs from before the unified Productos nav (unified-products spec):
  // redirect instead of 404ing — a stale service worker can serve old links.
  const target = redirectPath(tab, sub);
  if (target) {
    navigate(target);
    return matchRoute(target);
  }
  return { name: "admin", params: { tab, sub } };
}

// Canonical URL for a legacy admin route, or null when it's not legacy.
// /catalogo-admin/productos collapses to /productos (the list is the parent
// default — /productos/productos does not exist).
export function redirectPath(tab: string, sub: string): string | null {
  if (tab === "catalogo-admin") {
    if (!sub || sub === "productos") return "/productos";
    return `/productos/${sub}`;
  }
  if (tab === "inventario") return "/productos";
  return null;
}

// #608: a screen holding an in-progress capture can refuse route changes
// until the operator decides. The router only asks; the screen owns the
// dialog and clears the guard once the capture is gone.
export type BlockedExit = { intendedPath: string; nativeBack: boolean };
export type RouteGuard = {
  guardedPath: string;
  refuseLeave: () => boolean;
  onBlocked: (exit: BlockedExit) => void;
};
let routeGuard: RouteGuard | null = null;
export function setRouteGuard(guard: RouteGuard | null): void {
  routeGuard = guard;
}
export function getRouteGuard(): RouteGuard | null {
  return routeGuard;
}

// Synthetic popstates (ours) already passed the guard in navigate(); only
// NATIVE back/forward hits the interception below.
let suppressGuardOnNextPopstate = false;

export function navigate(path: string, state: Record<string, unknown> = {}, replace = false, bypassGuard = false): void {
  const guard = routeGuard;
  if (!bypassGuard && guard && guard.refuseLeave() && path !== guard.guardedPath) {
    guard.onBlocked({ intendedPath: path, nativeBack: false });
    return;
  }
  if (replace) window.history.replaceState(state, "", path);
  else window.history.pushState(state, "", path);
  suppressGuardOnNextPopstate = true;
  window.dispatchEvent(new PopStateEvent("popstate"));
}

// #608: a native back/forward that abandons a guarded route is undone here —
// the URL comes back and the guard's screen asks the operator instead of
// silently dumping her capture. Runs at MODULE level so every popstate
// consumer (useRoute, test harnesses, future screens) sees the restored path.
if (typeof window !== "undefined") {
  window.addEventListener("popstate", () => {
    if (suppressGuardOnNextPopstate) {
      suppressGuardOnNextPopstate = false;
      return;
    }
    const guard = routeGuard;
    if (!guard || !guard.refuseLeave() || window.location.pathname === guard.guardedPath) return;
    const left = window.location.pathname;
    window.history.pushState(window.history.state, "", guard.guardedPath);
    suppressGuardOnNextPopstate = true;
    window.dispatchEvent(new PopStateEvent("popstate"));
    guard.onBlocked({ intendedPath: left, nativeBack: true });
  });
}
