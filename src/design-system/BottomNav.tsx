import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { mobileSectionIdForTab, mobileSections, navigate, type PlatformRole, type Tab } from "./navItems";

// Re-export so existing imports (`import { BottomNav, type Tab }`) keep working.
export type { Tab };

// #582 — the compact mobile bar: at most FIVE first-level destinations
// (Inicio · Ventas · Inventario · Compras · Más), iOS-style — a recognizable
// icon over ONE short label line, a visible active state, comfortable tap
// targets and the real bottom safe area. Menu sections open their leaves in
// an upward sheet anchored to the bar (≤2 interactions to any page); «Más»
// gathers Administración and, for super_admin, Usuarios. Destinations, paths
// and permissions come from mobileSections — the SAME source as the sidebar,
// so the two navigations can never drift apart. The desktop sidebar is
// untouched.

const ICONS: Record<string, JSX.Element> = {
  // 24×24, stroke inherits currentColor — theme tokens decide the color.
  inicio: (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3.5 10.5 12 3.75l8.5 6.75" />
      <path d="M5.5 9.5V20h13V9.5" />
      <path d="M9.75 20v-5.5h4.5V20" />
    </svg>
  ),
  ventas: (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M5 8h14l-1.2 11a1.8 1.8 0 0 1-1.8 1.6H8a1.8 1.8 0 0 1-1.8-1.6L5 8Z" />
      <path d="M9 11V6.5a3 3 0 0 1 6 0V11" />
    </svg>
  ),
  catalogo: (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M4 8.5 12 4.5l8 4v7L12 19.5 4 15.5v-7Z" />
      <path d="M4 8.5 12 12.5l8-4M12 12.5v7" />
    </svg>
  ),
  abastecimiento: (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M4 5h2.2l1.3 10.2a1.6 1.6 0 0 0 1.6 1.4h7.6a1.6 1.6 0 0 0 1.6-1.3L20 8.5H7" />
      <circle cx="9.75" cy="20" r="1.15" />
      <circle cx="16.75" cy="20" r="1.15" />
    </svg>
  ),
  administracion: (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="5.5" cy="12" r="1.3" />
      <circle cx="12" cy="12" r="1.3" />
      <circle cx="18.5" cy="12" r="1.3" />
    </svg>
  ),
};

export function BottomNav({
  active,
  storeType,
  userRole,
}: {
  active: Tab;
  storeType: import("../types").StoreType;
  userRole?: PlatformRole;
}) {
  const sections = mobileSections(storeType, userRole);
  const [openSection, setOpenSection] = useState<string | null>(null);
  const navRef = useRef<HTMLElement>(null);

  // Reserve content space from the REAL bar height (icon + label + safe
  // area, adaptable to larger theme fonts): the shell consumes
  // --bottom-nav-height so the last row of any list stays fully tappable —
  // never a guessed pixel offset (#582 acceptance).
  useLayoutEffect(() => {
    const nav = navRef.current;
    if (!nav) return;
    const measure = () =>
      document.documentElement.style.setProperty("--bottom-nav-height", `${nav.getBoundingClientRect().height}px`);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(nav);
    return () => observer.disconnect();
  }, []);

  // Close the upward sheet on outside-click or Esc.
  useEffect(() => {
    if (!openSection) return;
    const onDoc = (e: MouseEvent) => {
      if (!navRef.current?.contains(e.target as Node)) setOpenSection(null);
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpenSection(null);
    document.addEventListener("mousedown", onDoc);
    window.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDoc);
      window.removeEventListener("keydown", onKey);
    };
  }, [openSection]);

  // Close ONLY on an actual route change out of the open section — not when
  // the sheet opens while another section's page is active.
  const prevActive = useRef(active);
  useEffect(() => {
    if (prevActive.current === active) return;
    prevActive.current = active;
    if (openSection && mobileSectionIdForTab(active) !== openSection) {
      setOpenSection(null);
    }
  }, [active, openSection, storeType, userRole]);

  return (
    <nav
      ref={navRef}
      className="fixed bottom-0 inset-x-0 z-30 flex border-t border-rule/80 bg-paper/95 backdrop-blur-sm md:hidden"
      style={{ paddingBottom: "env(safe-area-inset-bottom)" }}
      aria-label="Navegación principal"
    >
      {sections.map((section) => {
        const sectionId = mobileSectionIdForTab(active);
        const onSection = section.id === sectionId;
        const menuOpen = section.kind === "menu" && openSection === section.id;
        const icon = ICONS[section.id] ?? ICONS.administracion;
        return (
          <button
            key={section.id}
            onClick={() => {
              if (section.kind === "home") {
                navigate(section.path);
                return;
              }
              setOpenSection((v) => (v === section.id ? null : section.id));
            }}
            aria-current={onSection ? "page" : undefined}
            aria-expanded={section.kind === "menu" ? menuOpen : undefined}
            aria-haspopup={section.kind === "menu" ? "menu" : undefined}
            className={`relative flex min-h-[3.25rem] flex-1 flex-col items-center justify-center gap-0.5 px-0.5 py-1.5 transition-colors ${
              onSection || menuOpen ? "text-ink" : "text-ink-soft/55"
            }`}
          >
            <span className="h-[22px] w-[22px]">{icon}</span>
            <span className="max-w-full whitespace-nowrap text-[11px] font-semibold leading-none">{section.label}</span>
            {onSection && (
              <span className="absolute top-0 left-1/2 h-[3px] w-8 -translate-x-1/2 rounded-full bg-terracotta" />
            )}
          </button>
        );
      })}
      {/* The open section's sheet anchors to the NAV itself (a bottom sheet
          above the bar), never to its tab — full width keeps every leaf
          tappable at any viewport (#454 r2, kept). */}
      {openSection && (
        <div
          role="menu"
          className="absolute bottom-full inset-x-2 mb-2 rounded-lg border border-rule bg-paper py-1 shadow-lift"
          style={{ animation: "dropdownIn var(--motion-fast) var(--ease-smooth)" }}
        >
          {(sections.find((section) => section.id === openSection && section.kind === "menu") as
            | { leaves: Array<{ id: Tab; label: string; path: string }> }
            | undefined)?.leaves.map((leaf) => {
            const childOn = leaf.id === active;
            return (
              <button
                key={leaf.id}
                role="menuitem"
                onClick={() => {
                  navigate(leaf.path);
                  setOpenSection(null);
                }}
                aria-current={childOn ? "page" : undefined}
                className={`block w-full px-4 py-2.5 text-center text-sm focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-ink focus-visible:outline-offset-[-2px] ${
                  childOn ? "font-semibold text-terracotta" : "text-ink"
                }`}
              >
                {leaf.label}
              </button>
            );
          })}
        </div>
      )}
    </nav>
  );
}
