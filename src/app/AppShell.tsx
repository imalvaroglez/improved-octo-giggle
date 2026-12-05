import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useStore } from "./StoreProvider";
import { useAuth } from "./firebase/AuthProvider";
import { useRoute } from "./router";
import {
  BottomNav,
  StoreSwitcher,
  Sidebar,
  Sheet,
  Button,
  IconButton,
  ThemePicker,
  CommandPalette,
  EmptyState,
  Screen,
  ScreenHeader,
  type CommandGroup,
  type Tab,
} from "../design-system";
import { visibleNav, navigate } from "../design-system/navItems";
import { VersionFooter } from "./VersionFooter";
import { HomeScreen } from "../features/home/HomeScreen";
import { CatalogScreen } from "../features/catalog/CatalogScreen";
import { CategoriesScreen } from "../features/catalog/CategoriesScreen";
import { OrdersScreen } from "../features/orders/OrdersScreen";
import { OrderEditorScreen } from "../features/orders/OrderEditorScreen";
import { OrderViewScreen } from "../features/orders/OrderViewScreen";
import { CustomersScreen } from "../features/customers/CustomersScreen";
import { PurchasesScreen } from "../features/inventory/PurchasesScreen";
import { ExpensesScreen } from "../features/expenses/ExpensesScreen";
import { MonthlyCloseScreen } from "../features/close/MonthlyCloseScreen";
import { PackagingScreen } from "../features/packaging/PackagingScreen";
import { PricingRulesScreen } from "../features/pricing/PricingRulesScreen";
import { PricingStrategyScreen } from "../features/pricing/PricingStrategyScreen";
import { PointsOfSaleScreen } from "../features/points/PointsOfSaleScreen";
import { ResellerRankingScreen } from "../features/close/ResellerRankingScreen";
import { PriceDiagnosticsScreen } from "../features/pricing/PriceDiagnosticsScreen";
import { ContributionSimulatorScreen } from "../features/pricing/ContributionSimulatorScreen";
import { ProfitDistributionScreen } from "../features/close/ProfitDistributionScreen";
import { ProfitSimulatorScreen } from "../features/close/ProfitSimulatorScreen";
import { StoreSettingsScreen } from "../features/stores/StoreSettingsScreen";
import { PlatformUsersScreen } from "../features/users/PlatformUsersScreen";

const TAB_FOR_PATH: Record<string, Tab> = {
  "": "inicio",
  productos: "productos",
  pedidos: "pedidos",
  clientes: "clientes",
  usuarios: "usuarios",
};

export function AppShell() {
  const { state, activeStore, setActiveStore } = useStore();
  const { user, enabled: authEnabled, signOut } = useAuth();
  const route = useRoute();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const mobileHeaderRef = useRef<HTMLElement>(null);
  const [cmdOpen, setCmdOpen] = useState(false);

  const seg = route.name === "admin" ? route.params.tab ?? "" : "";
  const sub = route.name === "admin" ? route.params.sub ?? "" : "";
  const pointId = route.name === "admin" ? route.params.pointId ?? null : null;
  // #668: the read-only order consultation route carries the order id.
  const routeOrderId = route.name === "admin" ? route.params.orderId ?? null : null;
  const storeSettingsRoute = seg === "tienda" && sub === "configuracion";
  // The productos parent renders the list by default and resolves to a child
  // tab when a sub-route is present (/productos/categorias). Legacy
  // /catalogo-admin and /inventario URLs never reach here (router redirects).
  let tab: Tab;
  if (storeSettingsRoute) {
    tab = "tienda";
  } else if (seg === "productos") {
    tab = sub === "categorias" ? "productos_categorias" : sub === "compras" ? "productos_compras" : sub === "gastos" ? "productos_gastos" : sub === "empaques" ? "productos_empaques" : sub === "reglas" ? "productos_reglas" : sub === "estrategia" ? "productos_estrategia" : sub === "cierre" ? "productos_cierre" : sub === "reparto" ? "productos_reparto" : sub === "simulador" ? "productos_simulador" : sub === "simulador-contribucion" ? "productos_simulador_contribucion" : sub === "diagnostico" ? "productos_diagnostico" : sub === "ranking" ? "productos_ranking" : "productos";
  } else if (seg === "ventas" && sub === "puntos") {
    // #524: Ventas → Puntos de venta.
    tab = "ventas_puntos";
  } else {
    tab = TAB_FOR_PATH[seg] ?? "inicio";
  }

  // The document owns scrolling; a new route starts at its content heading.
  useEffect(() => {
    if (document.scrollingElement) document.scrollingElement.scrollTop = 0;
  }, [seg, sub, pointId, activeStore?.id]);

  // Sticky content follows the actual mobile header height, including safe area
  // and larger theme fonts; no second scroll region or guessed pixel offset.
  useLayoutEffect(() => {
    const header = mobileHeaderRef.current;
    if (!header) return;
    const measure = () => header.parentElement?.style.setProperty("--admin-header-height", `${header.getBoundingClientRect().height}px`);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(header);
    return () => observer.disconnect();
  }, [activeStore?.id, tab, user?.role]);

  // Cmd/Ctrl+K opens the command palette. Global while the shell is mounted.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setCmdOpen((v) => !v);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  if (!activeStore) return null;

  const canManageStore = user?.role === "super_admin" || activeStore.ownerUid === user?.uid;

  if (storeSettingsRoute && !canManageStore) {
    return (
      <Screen>
        <EmptyState
          title="No tienes permiso"
          subtitle="Solo la persona dueña o la administración pueden administrar esta tienda."
          action={<Button variant="secondary" onClick={() => navigate("/")}>Volver al inicio</Button>}
        />
      </Screen>
    );
  }

  if (tab === "usuarios" && user?.role !== "super_admin") {
    return (
      <Screen>
        <EmptyState
          title="No tienes permiso"
          subtitle="Solo la administración de la plataforma puede consultar esta lista."
          action={<Button variant="secondary" onClick={() => navigate("/")}>Volver al inicio</Button>}
        />
      </Screen>
    );
  }

  const nav = visibleNav(activeStore.type, user?.role);
  const commands: CommandGroup[] = [
    {
      group: "Ir a",
      items: [
        ...nav.flat,
        ...nav.areas.flatMap((area) => area.children),
      ].map((leaf) => ({
        id: leaf.id,
        label: leaf.label,
        onSelect: () => navigate(leaf.path),
      })),
    },
  ];

  let screen;
  switch (tab) {
    case "productos":
      screen = <CatalogScreen />;
      break;
    case "productos_categorias":
      screen = <CategoriesScreen />;
      break;
    case "productos_compras":
      screen = <PurchasesScreen />;
      break;
    case "productos_gastos":
      screen = <ExpensesScreen />;
      break;
    case "productos_cierre":
      // #129 stage: read-only preview; key per store so switching stores
      // never carries another store's month state.
      screen = <MonthlyCloseScreen key={activeStore?.id ?? "store"} />;
      break;
    case "productos_empaques":
      // key: switching stores must never carry one store's draft into another.
      screen = <PackagingScreen key={activeStore?.id ?? "store"} />;
      break;
    case "productos_reglas":
      screen = <PricingRulesScreen key={activeStore?.id ?? "store"} />;
      break;
    case "productos_ranking":
      // FER-17 (#132): private monthly top; key per store so switching stores
      // never carries another store's month state.
      screen = <ResellerRankingScreen key={activeStore?.id ?? "store"} />;
      break;
    case "productos_reparto":
      // #459: the REAL distribution over closed periods (#128 engine); key
      // per store so switching stores never carries another store's inputs.
      screen = <ProfitDistributionScreen key={activeStore?.id ?? "store"} />;
      break;
    case "productos_simulador":
      // #459: the what-if simulator — same canonical engine, zero writes.
      screen = <ProfitSimulatorScreen key={activeStore?.id ?? "store"} />;
      break;
    case "productos_diagnostico":
      screen = <PriceDiagnosticsScreen key={activeStore?.id ?? "store"} />;
      break;
    case "productos_simulador_contribucion":
      screen = <ContributionSimulatorScreen key={activeStore?.id ?? "store"} />;
      break;
    case "productos_estrategia":
      // key: switching stores must never carry one store's draft into another.
      screen = <PricingStrategyScreen key={activeStore?.id ?? "store"} />;
      break;
    case "ventas_puntos":
      // key: switching stores must never carry one store's points into another.
      screen = <PointsOfSaleScreen key={activeStore?.id ?? "store"} openPointId={pointId} />;
      break;
    case "pedidos":
      // key={sub}: back/forward between two editors must remount the form, or
      // the frozen useState draft of order A would edit/save over order B.
      // #668: sub "ver" is the read-only consultation of the order in params.
      screen = sub === "ver" && routeOrderId
        ? <OrderViewScreen key={`ver-${routeOrderId}`} orderId={routeOrderId} />
        : sub ? <OrderEditorScreen key={sub} /> : <OrdersScreen />;
      break;
    case "clientes":
      screen = <CustomersScreen />;
      break;
    case "usuarios":
      screen = <PlatformUsersScreen userRole={user?.role} />;
      break;
    case "tienda":
      screen = (
        <Screen>
          <ScreenHeader
            title="Administrar tienda"
            subtitle={activeStore.name}
            action={<Button variant="ghost" onClick={() => navigate("/")}>← Inicio</Button>}
          />
          <div className="mx-auto max-w-5xl">
            <StoreSettingsScreen storeId={activeStore.id} onDeleted={() => navigate("/")} />
          </div>
        </Screen>
      );
      break;
    default:
      screen = <HomeScreen />;
  }

  return (
    <div className="md:flex min-h-dvh">
      {/* Desktop sidebar */}
      <Sidebar
        active={tab}
        storeType={activeStore.type}
        userRole={user?.role}
        switcher={<StoreSwitcher stores={state.stores} activeStore={activeStore} onSelect={setActiveStore} />}
        onOpenSettings={() => setSettingsOpen(true)}
        onOpenStoreSettings={canManageStore ? () => navigate("/tienda/configuracion") : undefined}
        onChangeStore={user ? () => setActiveStore(null) : undefined}
      />

      {/* Main column (mobile: header + scroll + bottom nav; desktop: scroll only) */}
      <div className="flex flex-col min-h-dvh min-w-0 flex-1">
        {/* Mobile-only top header */}
        <header
          ref={mobileHeaderRef}
          className="md:hidden sticky top-0 z-20 bg-paper/90 backdrop-blur-sm px-4 py-3 flex items-center justify-between border-b border-rule/60"
          style={{ paddingTop: "calc(env(safe-area-inset-top) + 0.75rem)" }}
        >
          <StoreSwitcher stores={state.stores} activeStore={activeStore} onSelect={setActiveStore} />
          <div className="flex items-center gap-2">
            {canManageStore && (
              <Button variant="ghost" size="sm" onClick={() => navigate("/tienda/configuracion")}>
                Tienda
              </Button>
            )}
            <IconButton
              variant="ghost"
              onClick={() => setSettingsOpen(true)}
              aria-label="Opciones"
              className="text-xl"
            >
              ⚙️
            </IconButton>
          </div>
        </header>

        {/* #582: the bar publishes its REAL height (icon + label + safe
            area) as --bottom-nav-height; content reserves exactly that, so
            the last row/button of any list stays fully readable and
            tappable above the bar. Desktop has no bar — plain rhythm. */}
        <main className="flex-1 min-w-0 pb-[calc(var(--bottom-nav-height,4.75rem)_+_var(--toast-reserved-height,0px))] md:pb-[max(2rem,var(--toast-reserved-height,0px))]">{screen}</main>

        {/* Version + release notes at the panel footer (#179) */}
        <VersionFooter />

        {/* Mobile-only bottom nav */}
        <BottomNav active={tab} storeType={activeStore.type} userRole={user?.role} />
      </div>

      <Sheet open={settingsOpen} onClose={() => setSettingsOpen(false)} title="Opciones">
        <div className="space-y-5">
          <div className="space-y-2">
            <h3 className="text-xs font-semibold text-ink-soft uppercase tracking-wide">Tema</h3>
            <ThemePicker />
          </div>

          {authEnabled && user && (
            <div className="space-y-3">
              <h3 className="text-xs font-semibold text-ink-soft uppercase tracking-wide">Cuenta</h3>
              <p className="text-sm text-ink-soft">
                Conectado como <span className="font-semibold text-ink">{user.email}</span>
                {user.role === "super_admin" && " · administrador"}
              </p>
              <p className="text-xs text-ink-soft">Tus tiendas se sincronizan en la nube.</p>
              <Button
                variant="secondary"
                full
                onClick={() => {
                  signOut();
                  setSettingsOpen(false);
                }}
              >
                Cerrar sesión
              </Button>
            </div>
          )}

        </div>
      </Sheet>

      <CommandPalette open={cmdOpen} onClose={() => setCmdOpen(false)} commands={commands} />
    </div>
  );
}
