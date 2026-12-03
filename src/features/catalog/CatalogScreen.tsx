import { useCallback, useEffect, useState } from "react";
import { useListRestore } from "../../lib/listRestore";
import { useStore, newProduct } from "../../app/StoreProvider";
import {
  Button,
  Card,
  Badge,
  EmptyState,
  ScreenHeader,
  Screen,
  Sheet,
  ProductImage,
  Dropdown,
  DropdownItem,
  DropdownSeparator,
  IconButton,
  SelectField,
  TextField,
  Dialog,
  StatRow,
  useToast,
} from "../../design-system";
import { ProductForm } from "./ProductForm";
import { productCreationDefaults } from "./productDefaults";
import { CATEGORY_LABELS } from "../../lib/labels";
import { productsForStore, activeCategoriesForStore } from "../../lib/selectors";
import { committedBreakdownForProduct, committedForProduct, stockAlertLevel, stockAlertText } from "../../lib/inventory";
import { isVariantProduct, totalStock, variantSku } from "../../lib/variants";
import { defaultTier, tiersForStore } from "../../lib/pricing";
import type { PriceTierDef } from "../../types";
import { navigate } from "../../lib/router";
import { setReturnOrigin } from "../../lib/returnOrigin";
import { publicPrice, profit, formatMoney, formatMoneyPlain } from "../../lib/money";
import { nowIso } from "../../lib/dates";
import type { Customer, Order, Product } from "../../types";
import type { StatusTone } from "../../design-system";

// Primary gallery image for the thumb (first isPrimary, else first image, else
// legacy imageUrl). Never leaks private fields — imageUrl is public by design.
function primaryThumb(p: Product): string | undefined {
  const imgs = p.images;
  if (imgs && imgs.length > 0) {
    return (imgs.find((i) => i.isPrimary) ?? imgs[0]).url;
  }
  return p.imageUrl;
}

// Governed by `status` only — matches selectors.publicProductsForStore (the
// source of truth for the public catalog). isPublic is legacy and ignored here
// to avoid the "Privado" ambiguity (a published product with isPublic=false was
// shown in the catalog but badged "Privado" in admin). draft = Borrador (not
// visible), published = Publicado (visible), archived = Archivado.
function statusLabel(p: Product): string {
  if (p.status === "draft") return "Borrador";
  if (p.status === "archived") return "Archivado";
  return "Publicado";
}
function statusTone(p: Product): StatusTone {
  if (p.status === "draft") return "neutral";
  if (p.status === "archived") return "neutral";
  return "success";
}

type SortKey = "createdAt" | "name" | "price" | "stock" | "committed" | "physical";
type StockFilter = "all" | "positive" | "zero" | "negative" | "missing";
type ChoiceFilter = "all" | "yes" | "no";
type CatalogFilters = {
  sortKey: SortKey;
  sortDesc: boolean;
  categoryFilter: string;
  restockOnly: boolean;
  search: string;
  availableFilter: StockFilter;
  committedFilter: StockFilter;
  physicalFilter: StockFilter;
  statusFilter: "all" | "published" | "draft" | "archived";
  featuredFilter: ChoiceFilter;
  newFilter: ChoiceFilter;
  variantFilter: string;
  priceMin: string;
  priceMax: string;
};
const STOCK_FILTER_OPTIONS = [
  { value: "all", label: "Cualquier existencia" },
  { value: "positive", label: "Mayor que cero" },
  { value: "zero", label: "En cero" },
  { value: "negative", label: "Negativa" },
  { value: "missing", label: "Sin dato" },
] as const;

// Natural direction per key: Fecha desc (recientes), Nombre/Precio/Disponible/Físico asc,
// Comprometido desc. Ties always resolve by name ("es" collation, ascending).
const SORT_DEFAULTS: Record<SortKey, { desc: boolean; label: string }> = {
  createdAt: { desc: true, label: "Fecha" },
  name: { desc: false, label: "Nombre" },
  price: { desc: false, label: "Precio" },
  stock: { desc: false, label: "Disponible" },
  committed: { desc: true, label: "Comprometido" },
  physical: { desc: false, label: "Físico" },
};

function compareBy(key: SortKey, a: Product, b: Product, defaultTierId: string): number {
  switch (key) {
    case "name":
      return a.name.localeCompare(b.name, "es");
    // Effective public price = what the card shows: default tier for tiered
    // stores, single price for on-demand. Missing prices sink to the bottom.
    case "price":
      return (
        (publicPrice(a, defaultTierId) ?? Infinity) -
        (publicPrice(b, defaultTierId) ?? Infinity)
      );
    case "stock":
      // #365: same aggregate as the alert/badges (totalStock) — the erased
      // design-level field sank color designs below every tracked product.
      return compareNullable(totalStock(a), totalStock(b));
    case "committed":
    case "physical":
      return 0;
    case "createdAt":
      // ISO timestamps sort lexicographically.
      return a.createdAt.localeCompare(b.createdAt);
  }
}

function compareNullable(left: number | null, right: number | null): number {
  if (left === null) return right === null ? 0 : 1;
  if (right === null) return -1;
  return left - right;
}

function normalizeSearch(value: string): string {
  return value.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLocaleLowerCase("es-MX").trim();
}

function matchesStock(value: number | null, filter: StockFilter): boolean {
  if (filter === "all") return true;
  if (value === null || !Number.isFinite(value)) return filter === "missing";
  if (filter === "positive") return value > 0;
  if (filter === "zero") return value === 0;
  if (filter === "negative") return value < 0;
  return false;
}

function matchesChoice(value: boolean | undefined, filter: ChoiceFilter): boolean {
  if (filter === "all") return true;
  return filter === "yes" ? value === true : value !== true;
}

function ProductCard({
  product,
  isTiered,
  tiers,
  committed,
  onCommitted,
  onEdit,
  onDelete,
  onAdjust,
}: {
  product: Product;
  isTiered: boolean;
  tiers: PriceTierDef[];
  committed: number;
  /** #463: open the per-order breakdown of the committed pieces. */
  onCommitted: () => void;
  onEdit: () => void;
  onDelete: () => void;
  onAdjust: (delta: number) => void;
}) {
  const [menu, setMenu] = useState(false);
  // Stable callback so the Dropdown effect (which depends on `onClose`) does not
  // tear down and re-add its listeners on every parent render while open.
  const closeMenu = useCallback(() => setMenu(false), []);
  const p = publicPrice(product);
  const est = p != null ? profit(p, product.cost) : undefined;
  // FER-09: one derivation for the whole app (default threshold included).
  const alert = isTiered ? stockAlertLevel(product) : null;
  // #124/M5 via #355: "sin dato" is NOT "agotado" — a color design with no
  // captured shelf shows no existence line at all, never a lying 0.
  const variantStock = isVariantProduct(product) ? totalStock(product) : null;

  return (
    <Card onClick={onEdit} className="p-4 sm:p-5">
      <div className="flex gap-4">
        <ProductImage src={primaryThumb(product)} alt={product.name} size="thumb" />
        <div className="flex-1 min-w-0">
          <div className="flex items-start justify-between gap-2">
            <div className="flex flex-col gap-1 min-w-0">
              <h3 className="font-semibold text-ink truncate">{product.name}</h3>
              <div className="flex gap-1 flex-wrap">
                <Badge tone={statusTone(product)}>{statusLabel(product)}</Badge>
                {product.isFeatured && <Badge tone="accent">★</Badge>}
                {product.isNew && <Badge tone="info">Nuevo</Badge>}
              </div>
            </div>
            {/* Stop propagation so opening the menu / picking an item does not
                also trigger the card's onClick (edit). */}
            <div onClick={(e) => e.stopPropagation()}>
              <Dropdown
                open={menu}
                onClose={closeMenu}
                trigger={
                  <IconButton
                    variant="ghost"
                    aria-label="Acciones"
                    aria-haspopup="menu"
                    aria-expanded={menu}
                    onClick={() => setMenu((v) => !v)}
                    className="text-xl -mr-1"
                  >
                    ⋯
                  </IconButton>
                }
              >
                <DropdownItem onClick={() => { closeMenu(); onEdit(); }}>Editar</DropdownItem>
                <DropdownSeparator />
                <DropdownItem tone="danger" onClick={() => { closeMenu(); onDelete(); }}>Eliminar</DropdownItem>
              </Dropdown>
            </div>
          </div>
          <p className="text-xs text-ink-soft">{CATEGORY_LABELS[product.category]}</p>
          {(product.sku || product.variants?.length) && (
            <p className="text-xs text-on-surface-soft">
              {product.sku && <>Clave: {product.sku}</>}
              {product.sku && product.variants?.length ? " · " : ""}
              {product.variants?.map((variant) => {
                const variantKey = variantSku(product.sku, variant);
                return `${variant.color}${variantKey ? ` · ${variantKey}` : ""}`;
              }).join(", ")}
            </p>
          )}

          {isTiered ? (
            <>
              {/* #294: all levels side by side, aligned across rows — compare a
                  change without opening each piece. A missing price is shown as
                  such ("—"), never as $0. */}
              <div className="flex flex-wrap gap-x-4 gap-y-0.5 mt-2 text-xs">
                {tiers.map((tier) => {
                  const price = product.prices?.[tier.id];
                  // #294 r2: 0 is NOT a price either — the form persists a
                  // cleared field as 0, and the app's own gates treat !(p>0)
                  // as absent. Never render «Mayoreo $0» as a legit price.
                  const hasPrice = typeof price === "number" && price > 0;
                  return (
                    <span key={tier.id} className={hasPrice ? "text-ink" : "text-on-surface-soft"}>
                      {tier.label}{" "}
                      {hasPrice
                        ? <b>{formatMoneyPlain(price)}</b>
                        : <span title="Sin precio para este nivel" aria-label="Sin precio para este nivel">—</span>}
                    </span>
                  );
                })}
              </div>
              <div className="flex gap-3 mt-1 text-xs">
                {/* #294: the default price already rides the tier row above —
                    only the stock context remains here (nothing duplicated). */}
                {isVariantProduct(product) ? (
                  variantStock != null ? (
                    <>
                      <span className={alert ? "text-danger font-semibold" : "text-on-surface-soft"}>
                        Existencia: {variantStock} en {product.variants!.length}{" "}
                        {product.variants!.length === 1 ? "color" : "colores"}
                      </span>
                      {/* #365: color designs have no ± block — this badge is
                          their Agotado/Faltan N/Quedan N, same derivation as
                          Inicio's "Por surtir". */}
                      {alert && (
                        <Badge tone={alert === "out" ? "danger" : "warning"}>
                          {stockAlertText(product)}
                        </Badge>
                      )}
                      {/* #463: color designs get the same drill-down from
                          their existence line — the rows carry each color's
                          pieces. */}
                      {committed > 0 && (
                        <Button
                          variant="ghost"
                          size="sm"
                          className="px-1.5! py-0! -my-0.5 text-on-surface-soft underline decoration-dotted underline-offset-2"
                          aria-label={`Ver pedidos con piezas comprometidas (${committed})`}
                          onClick={(e) => {
                            e.stopPropagation(); // same as the ± controls
                            onCommitted();
                          }}
                        >
                          Comprometidas: {committed}
                        </Button>
                      )}
                    </>
                  ) : null
                ) : typeof product.quantityOnHand === "number" ? (
                  <span className={alert ? "text-danger font-semibold" : "text-on-surface-soft"}>
                    Existencia: {product.quantityOnHand}
                  </span>
                ) : null}
              </div>
              {/* Tiered stats + manual ± moved from the old InventoryScreen
                  (unified-products): Disponible/Comprometido/Físico right on
                  the card. stopPropagation so the buttons don't open the edit
                  sheet (the whole card is clickable). */}
              {typeof product.quantityOnHand === "number" && !isVariantProduct(product) && (
                <div className="mt-3" onClick={(e) => e.stopPropagation()}>
                  <div className="flex items-center gap-2">
                    <IconButton
                      variant="secondary"
                      onClick={() => onAdjust(-1)}
                      aria-label="Restar uno"
                    >
                      −
                    </IconButton>
                    <span className="w-8 text-center text-lg font-extrabold text-ink">
                      {product.quantityOnHand}
                    </span>
                    <IconButton variant="primary" onClick={() => onAdjust(1)} aria-label="Sumar uno">
                      +
                    </IconButton>
                    {alert && (
                      <Badge tone={alert === "out" ? "danger" : "warning"}>
                        {stockAlertText(product)}
                      </Badge>
                    )}
                  </div>
                </div>
              )}
            </>
          ) : (
            <div className="flex gap-3 mt-2 text-xs">
              <span className="text-ink">
                Precio <b>{formatMoney(product.price)}</b>
              </span>
              {est != null && (
                <span className="text-success">Ganancia {formatMoney(est)}</span>
              )}
            </div>
          )}
        </div>
      </div>
      {isTiered && typeof product.quantityOnHand === "number" && (
        <div className="grid grid-cols-[minmax(0,1.1fr)_minmax(0,1.2fr)_minmax(0,.8fr)] gap-x-4 mt-4 min-w-0">
          <StatRow label="Disponible">{product.quantityOnHand}</StatRow>
          <StatRow
            label="Comprometido"
            nowrapLabel
            tone={committed > 0 ? "danger" : "default"}
            {...(committed > 0
              ? {
                  onClick: (event: React.MouseEvent<HTMLButtonElement>) => {
                    // The card itself opens the editor on click — the
                    // drill-down owns its full area without bubbling.
                    event.stopPropagation();
                    onCommitted();
                  },
                  interactiveTitle: `Ver pedidos con piezas comprometidas (${committed})`,
                }
              : {})}
          >
            {/* #463 r2 (revisión UX): the WHOLE cell is the tap target — a
                lone underlined figure was unreachable on touch. The dotted
                underline stays as the visual affordance; zero stays a plain
                number (no dead control). */}
            {committed > 0 ? <span className="underline decoration-dotted underline-offset-2">{committed}</span> : committed}
          </StatRow>
          <StatRow label="Físico">{product.quantityOnHand + committed}</StatRow>
        </div>
      )}
    </Card>
  );
}

export function CatalogScreen() {
  const { state, activeStore, deleteProduct, upsertProduct } = useStore();
  const toast = useToast();
  const [editing, setEditing] = useState<Product | null>(null);
  const [creating, setCreating] = useState(false);
  const [deleting, setDeleting] = useState<Product | null>(null);
  // #463: the product whose committed pieces are being reconciled.
  const [committedFor, setCommittedFor] = useState<Product | null>(null);
  // #233: keep sort/filter/scroll when returning from a product's editor.
  const { filters, setFilters, restoreScroll } = useListRestore<CatalogFilters>(`products:${activeStore?.id ?? ""}:${activeStore?.type ?? ""}`, {
    sortKey: "createdAt", sortDesc: true, categoryFilter: "", restockOnly: false,
    search: "", availableFilter: "all", committedFilter: "all", physicalFilter: "all",
    statusFilter: "all", featuredFilter: "all", newFilter: "all", variantFilter: "", priceMin: "", priceMax: "",
  });
  const [advancedFiltersOpen, setAdvancedFiltersOpen] = useState(false);
  useEffect(() => {
    restoreScroll();
  }, [restoreScroll]);
  const sortKey = filters.sortKey as SortKey;
  const sortDesc = filters.sortDesc;
  const categoryFilter = filters.categoryFilter;
  const restockOnly = filters.restockOnly;
  const search = filters.search;
  const setFilter = <K extends keyof CatalogFilters>(key: K, value: CatalogFilters[K]) =>
    setFilters((previous) => ({ ...previous, [key]: value }));
  const setSortKey = (next: SortKey) => setFilter("sortKey", next);
  const setSortDesc = (next: boolean) => setFilter("sortDesc", next);
  const setCategoryFilter = (next: string) => setFilter("categoryFilter", next);
  const setRestockOnly = (next: boolean) => setFilter("restockOnly", next);


  if (!activeStore) return null;
  const isTiered = activeStore.type === "inventory_tiered";
  // The store type can change while the screen stays mounted (Administrar →
  // tipo); drop a stale stock sort so the select never points at a missing option.
  const effectiveSortKey: SortKey = (sortKey === "stock" || sortKey === "committed" || sortKey === "physical") && !isTiered ? "createdAt" : sortKey;
  const defaultId = defaultTier(activeStore)?.id ?? "t_retail";
  const products = productsForStore(state.products, activeStore.id);
  const categories = activeCategoriesForStore(state.categories, activeStore.id);
  // Filter matches REAL categories (categoryIds, primary or secondary) — not
  // the legacy `category` enum the badges paint. Sorting is local to this
  // screen; productsForStore (shared selector) stays untouched.
  // #344: "Por surtir" uses the SAME derivation as Inicio's card
  // (stockAlertLevel — the saved threshold or the conservative default);
  // a hand-rolled lowStockAt-only check undercounted products without an
  // explicit threshold and disagreed with the number that sent Fer here.
  const committedByProduct = new Map(products.map((product) => [
    product.id,
    committedForProduct(state.orders, activeStore.id, product.id),
  ]));
  const normalizedQuery = normalizeSearch(search);
  const filtered = products.filter((product) => {
    const committed = committedByProduct.get(product.id) ?? 0;
    const available = totalStock(product);
    const physical = available === null ? null : available + committed;
    const terms = [product.name, product.sku, ...(product.variants ?? []).flatMap((variant) => [
      variant.color,
      variant.sku,
      variant.skuSuffix,
      variantSku(product.sku, variant),
    ])];
    const searchable = normalizeSearch(terms.filter(Boolean).join(" "));
    const price = publicPrice(product, defaultId);
    const minPrice = filters.priceMin.trim() === "" ? null : Number(filters.priceMin);
    const maxPrice = filters.priceMax.trim() === "" ? null : Number(filters.priceMax);
    const status = product.status ?? "published";
    const normalizedVariantQuery = normalizeSearch(filters.variantFilter);
    const variantMatch = !normalizedVariantQuery || (product.variants ?? []).some((variant) =>
      normalizeSearch(`${variant.color} ${variant.sku ?? ""} ${variant.skuSuffix ?? ""} ${variantSku(product.sku, variant) ?? ""}`).includes(normalizedVariantQuery)
    );
    return (!normalizedQuery || searchable.includes(normalizedQuery)) &&
      (!categoryFilter || (product.categoryIds ?? []).includes(categoryFilter)) &&
      (!isTiered || !restockOnly || stockAlertLevel(product) !== null) &&
      (!isTiered || matchesStock(available, filters.availableFilter)) &&
      (!isTiered || matchesStock(committed, filters.committedFilter)) &&
      (!isTiered || matchesStock(physical, filters.physicalFilter)) &&
      (filters.statusFilter === "all" || status === filters.statusFilter) &&
      matchesChoice(product.isFeatured, filters.featuredFilter) &&
      matchesChoice(product.isNew, filters.newFilter) && variantMatch &&
      (minPrice === null || (price != null && price >= minPrice)) &&
      (maxPrice === null || (price != null && price <= maxPrice));
  });
  const sorted = [...filtered].sort((a, b) => {
    const committedA = committedByProduct.get(a.id) ?? 0;
    const committedB = committedByProduct.get(b.id) ?? 0;
    const availableA = totalStock(a);
    const availableB = totalStock(b);
    const cmp = effectiveSortKey === "committed"
      ? committedA - committedB
      : effectiveSortKey === "physical"
        ? compareNullable(availableA === null ? null : availableA + committedA, availableB === null ? null : availableB + committedB)
        : compareBy(effectiveSortKey, a, b, defaultId);
    if (cmp !== 0) return sortDesc ? -cmp : cmp;
    return a.name.localeCompare(b.name, "es");
  });
  const filterActive = search.trim() !== "" || categoryFilter !== "" || (isTiered && (restockOnly || filters.availableFilter !== "all" || filters.committedFilter !== "all" || filters.physicalFilter !== "all")) || filters.statusFilter !== "all" || filters.featuredFilter !== "all" || filters.newFilter !== "all" || filters.variantFilter.trim() !== "" || filters.priceMin !== "" || filters.priceMax !== "";
  const advancedFilterCount = [filters.committedFilter !== "all", filters.physicalFilter !== "all", filters.statusFilter !== "all", filters.featuredFilter !== "all", filters.newFilter !== "all", filters.variantFilter.trim() !== "", filters.priceMin !== "", filters.priceMax !== ""].filter(Boolean).length;
  const stockFilterLabel = (filter: StockFilter) => STOCK_FILTER_OPTIONS.find((option) => option.value === filter)?.label;
  const activeFilterLabels = [
    search.trim() ? `Buscar: ${search.trim()}` : "",
    categoryFilter ? `Categoría: ${categories.find((category) => category.id === categoryFilter)?.name ?? "seleccionada"}` : "",
    isTiered && filters.availableFilter !== "all" ? `Disponible: ${stockFilterLabel(filters.availableFilter)}` : "",
    isTiered && filters.committedFilter !== "all" ? `Comprometido: ${stockFilterLabel(filters.committedFilter)}` : "",
    isTiered && filters.physicalFilter !== "all" ? `Físico: ${stockFilterLabel(filters.physicalFilter)}` : "",
    isTiered && restockOnly ? "Por surtir" : "",
    filters.statusFilter !== "all" ? `Publicación: ${{ published: "Publicado", draft: "Borrador", archived: "Archivado" }[filters.statusFilter]}` : "",
    filters.featuredFilter !== "all" ? `Destacado: ${filters.featuredFilter === "yes" ? "Sí" : "No"}` : "",
    filters.newFilter !== "all" ? `Nuevo: ${filters.newFilter === "yes" ? "Sí" : "No"}` : "",
    filters.variantFilter.trim() ? `Variante: ${filters.variantFilter.trim()}` : "",
    filters.priceMin !== "" ? `Desde ${filters.priceMin}` : "",
    filters.priceMax !== "" ? `Hasta ${filters.priceMax}` : "",
  ].filter(Boolean);
  const sortOptions = (Object.keys(SORT_DEFAULTS) as SortKey[])
    .filter((k) => (k !== "stock" || isTiered) && ((k !== "committed" && k !== "physical") || isTiered))
    .map((k) => ({ value: k, label: SORT_DEFAULTS[k].label }));

  const changeSort = (next: SortKey) => {
    setSortKey(next);
    setSortDesc(SORT_DEFAULTS[next].desc);
  };

  return (
    <Screen>
      <ScreenHeader
        title="Catálogo"
        subtitle={
          filterActive
            ? `${filtered.length} de ${products.length} piezas`
            : `${products.length} ${products.length === 1 ? "producto" : "productos"}`
        }
        // #294 r2: at 390px the three actions overflowed the header (~115px
        // of horizontal scroll, «+ Agregar» invisible). Wrap to a second
        // row instead — tap targets unchanged.
        action={
          <div className="flex flex-wrap items-center justify-end gap-2">
            {/* #294: pricing strategy is reachable from the FIRST viewport —
                no hidden chevron inside a collapsed Productos sub-list. */}
            {isTiered && (
              <Button variant="ghost" size="sm" onClick={() => navigate("/productos/estrategia")}>
                Estrategia de precios
              </Button>
            )}
            {/* Preview what clients see — opens the public storefront in a new tab. */}
            <a
              href={`/catalogo/${activeStore.slug}`}
              target="_blank"
              rel="noreferrer"
            >
              <Button variant="secondary" size="sm">Ver público</Button>
            </a>
            <Button onClick={() => setCreating(true)}>+ Agregar</Button>
          </div>
        }
      />

      {products.length > 0 && (
        <div className="mb-5 space-y-2">
          <div className="w-full">
            <TextField
              label="Buscar productos"
              type="search"
              value={search}
              onChange={(event) => setFilter("search", event.target.value)}
              placeholder="Nombre o clave"
              autoComplete="off"
            />
          </div>
          <div className="flex flex-wrap items-end gap-2">
            <div className="w-[calc(50%-0.25rem)] min-w-36 sm:w-48 sm:min-w-0 sm:flex-1">
            <SelectField
              label="Categoría"
              value={categoryFilter}
              onChange={setCategoryFilter}
              options={[
                { value: "", label: "Todas" },
                ...categories.map((c) => ({ value: c.id, label: c.name })),
              ]}
            />
          </div>
          {isTiered && <div className="w-[calc(50%-0.25rem)] min-w-36 sm:w-48 sm:min-w-0 sm:flex-1">
            <SelectField
              label="Disponible"
              value={filters.availableFilter}
              onChange={(value) => setFilter("availableFilter", value as StockFilter)}
              options={STOCK_FILTER_OPTIONS.map((option) => ({ value: option.value, label: option.value === "all" ? "Cualquier cantidad" : option.label }))}
            />
          </div>}
          <div className="w-[calc(50%-0.25rem)] min-w-36 sm:w-48 sm:min-w-0 sm:flex-1">
            <SelectField
              label="Ordenar por"
              value={effectiveSortKey}
              onChange={changeSort}
              options={sortOptions}
            />
          </div>
          {isTiered && (
            <Button
              variant={restockOnly ? "primary" : "secondary"}
              size="sm"
              aria-pressed={restockOnly}
              onClick={() => setRestockOnly(!restockOnly)}
            >
              Por surtir
            </Button>
          )}
          <Button variant="secondary" size="sm" aria-expanded={advancedFiltersOpen} onClick={() => setAdvancedFiltersOpen(true)}>
            Más filtros{advancedFilterCount ? ` (${advancedFilterCount})` : ""}
          </Button>
          <IconButton
            variant="secondary"
            aria-label={sortDesc ? "Orden descendente" : "Orden ascendente"}
            onClick={() => setSortDesc(!sortDesc)}
          >
            {sortDesc ? "↓" : "↑"}
          </IconButton>
          {filterActive && (
            <Button variant="ghost" size="sm" aria-label="Limpiar filtros" onClick={() => setFilters({
              ...filters, categoryFilter: "", restockOnly: false, search: "", availableFilter: "all",
              committedFilter: "all", physicalFilter: "all", statusFilter: "all", featuredFilter: "all",
              newFilter: "all", variantFilter: "", priceMin: "", priceMax: "",
            })}>
              Limpiar
            </Button>
          )}
          </div>
          {filterActive && <p className="text-sm text-on-surface-soft" aria-live="polite">
            {filtered.length} de {products.length} productos
          </p>}
          {filterActive && <div className="flex flex-wrap gap-1" aria-label="Filtros activos">
            {activeFilterLabels.map((label) => <Badge key={label} tone="neutral">{label}</Badge>)}
          </div>}
        </div>
      )}

      {products.length === 0 ? (
        <EmptyState
          title="Sin productos"
          subtitle="Agrega tu primer producto al catálogo."
          icon={<div className="text-6xl">🛍️</div>}
        />
      ) : filtered.length === 0 ? (
        <EmptyState
          title="Sin resultados"
          subtitle={search.trim() ? "Prueba otra palabra o clave." : categoryFilter ? "Ningún producto en esta categoría." : "Prueba cambiar los filtros."}
          icon={<div className="text-6xl">🔍</div>}
        />
      ) : (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4">
          {sorted.map((p) => (
            <ProductCard
              key={p.id}
              product={p}
              isTiered={isTiered}
              tiers={tiersForStore(activeStore)}
              committed={committedForProduct(state.orders, activeStore.id, p.id)}
              onCommitted={() => setCommittedFor(p)}
              onEdit={() => setEditing(p)}
              onDelete={() => setDeleting(p)}
              onAdjust={(delta) => {
                // Physical-count corrections floor at 0 (same rule the old
                // InventoryScreen ± buttons had).
                if (typeof p.quantityOnHand !== "number") return;
                void upsertProduct({
                  ...p,
                  quantityOnHand: Math.max(0, p.quantityOnHand + delta),
                  updatedAt: nowIso(),
                }).catch(() => {
                  // #489: a rejected count must never fail silently.
                  toast.error("No se pudo actualizar la existencia. Revisa tu conexión e intenta de nuevo.");
                });
              }}
            />
          ))}
        </div>
      )}

      <Sheet open={advancedFiltersOpen} onClose={() => setAdvancedFiltersOpen(false)} title="Más filtros" contentClassName="space-y-4">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          {isTiered && <>
            <SelectField label="Comprometido" value={filters.committedFilter} onChange={(value) => setFilter("committedFilter", value as StockFilter)} options={STOCK_FILTER_OPTIONS as unknown as { value: StockFilter; label: string }[]} />
            <SelectField label="Físico" value={filters.physicalFilter} onChange={(value) => setFilter("physicalFilter", value as StockFilter)} options={STOCK_FILTER_OPTIONS as unknown as { value: StockFilter; label: string }[]} />
          </>}
          <SelectField label="Publicación" value={filters.statusFilter} onChange={(value) => setFilter("statusFilter", value as CatalogFilters["statusFilter"])} options={[{ value: "all", label: "Cualquier estado" }, { value: "published", label: "Publicado" }, { value: "draft", label: "Borrador" }, { value: "archived", label: "Archivado" }]} />
          <SelectField label="Destacado" value={filters.featuredFilter} onChange={(value) => setFilter("featuredFilter", value as ChoiceFilter)} options={[{ value: "all", label: "Todos" }, { value: "yes", label: "Sí" }, { value: "no", label: "No" }]} />
          <SelectField label="Nuevo" value={filters.newFilter} onChange={(value) => setFilter("newFilter", value as ChoiceFilter)} options={[{ value: "all", label: "Todos" }, { value: "yes", label: "Sí" }, { value: "no", label: "No" }]} />
          <TextField label="Color o clave de variante" value={filters.variantFilter} onChange={(event) => setFilter("variantFilter", event.target.value)} placeholder="Ej. dorado o ANI-01-D" />
          <TextField label="Precio desde" type="number" min="0" step="0.01" inputMode="decimal" value={filters.priceMin} onChange={(event) => setFilter("priceMin", event.target.value)} />
          <TextField label="Precio hasta" type="number" min="0" step="0.01" inputMode="decimal" value={filters.priceMax} onChange={(event) => setFilter("priceMax", event.target.value)} />
        </div>
        <div className="flex justify-end">
          <Button onClick={() => setAdvancedFiltersOpen(false)}>Ver {filtered.length} productos</Button>
        </div>
      </Sheet>

      {committedFor && activeStore && (
        <CommittedSheet
          product={committedFor}
          orders={state.orders}
          customers={state.customers}
          storeId={activeStore.id}
          onClose={() => setCommittedFor(null)}
        />
      )}
      <Sheet
        open={creating}
        onClose={() => setCreating(false)}
        title="Agregar producto"
      >
        <ProductForm
          product={productCreationDefaults(newProduct(activeStore.id), activeStore.slug)}
          onDone={() => setCreating(false)}
        />
      </Sheet>

      {editing && (
        <Sheet open onClose={() => setEditing(null)} title="Editar producto">
          <ProductForm product={editing} onDone={() => setEditing(null)} />
        </Sheet>
      )}

      <Dialog
        open={deleting !== null}
        title="Eliminar producto"
        tone="danger"
        onClose={() => setDeleting(null)}
        footer={
          <>
            <Button variant="ghost" onClick={() => setDeleting(null)}>Cancelar</Button>
            <Button variant="danger" onClick={async () => {
              if (deleting) {
                try {
                  await deleteProduct(deleting.id);
                } catch {
                  toast.error("No se pudo eliminar el producto. Intenta de nuevo.");
                  return;
                }
                toast.success(`«${deleting.name}» eliminado`);
              }
              setDeleting(null);
            }}>Eliminar</Button>
          </>
        }
      >
        ¿Eliminar <span className="font-semibold text-ink">{deleting?.name}</span>? Esta acción no se puede deshacer.
      </Dialog>
    </Screen>
  );
}

/** #463: the per-order breakdown of a product's committed pieces — Fer
 * reconciles the pieces she is counting with the orders that hold them, taps
 * the exact order, and comes back to the same list position (#233 keeps the
 * filters/scroll). One derivation (committedBreakdownForProduct) feeds both
 * the figure on the card and these rows, so they can never disagree. */
function CommittedSheet({
  product,
  orders,
  customers,
  storeId,
  onClose,
}: {
  product: Product;
  orders: Order[];
  customers: Customer[];
  storeId: string;
  onClose: () => void;
}) {
  const [showAll, setShowAll] = useState(false);
  const { total, rows } = committedBreakdownForProduct(orders, storeId, product.id);
  const INITIAL = 8;
  const visible = showAll ? rows : rows.slice(0, INITIAL);
  const nameOf = (customerId?: string) =>
    customers.find((customer) => customer.id === customerId)?.name ?? "Sin clienta";
  return (
    <Sheet open onClose={onClose} title={`Piezas comprometidas · ${product.name}`}>
      {rows.length === 0 ? (
        <p className="text-sm text-on-surface-soft">
          Ninguna pieza de este producto está apartada para un pedido.
        </p>
      ) : (
        <div className="flex flex-col gap-2">
          <p className="text-xs text-on-surface-soft">
            {total} {total === 1 ? "pieza apartada" : "piezas apartadas"} en {rows.length}{" "}
            {rows.length === 1 ? "pedido" : "pedidos"}. Toca un pedido para abrirlo.
          </p>
          <ul className="flex flex-col gap-2">
            {visible.map((row) => (
              <li key={row.orderId}>
                <Button
                  variant="secondary"
                  full
                  className="justify-between! gap-3 text-left"
                  aria-label={`Abrir pedido ${row.reference}, ${row.total} ${row.total === 1 ? "pieza" : "piezas"}`}
                  onClick={() => {
                    onClose();
                    // #463: the pedido's back affordance must return to THIS
                    // catalog (task context), not to the orders list.
                    setReturnOrigin(row.orderId, "/productos");
                    navigate(`/pedidos/${row.orderId}`);
                  }}
                >
                  <span className="min-w-0 flex-1">
                    <span className="font-semibold">#{row.reference}</span>
                    <span className="text-on-surface-soft"> · {nameOf(row.customerId)}</span>
                    {row.lines.some((line) => line.variantId) && (
                      <span className="block text-xs text-on-surface-soft truncate">
                        {row.lines
                          .map((line) => `${line.variantColor ?? "Color"} ×${line.quantity}`)
                          .join(" · ")}
                      </span>
                    )}
                    {row.cancelled && (
                      <span className="block text-xs">
                        <Badge tone="warning">Pedido cancelado</Badge>
                      </span>
                    )}
                  </span>
                  <span className="serif-display tnum font-bold text-danger shrink-0">{row.total}</span>
                </Button>
              </li>
            ))}
          </ul>
          {rows.length > INITIAL && !showAll && (
            <Button variant="ghost" onClick={() => setShowAll(true)}>
              Mostrar los {rows.length - INITIAL} pedidos restantes
            </Button>
          )}
        </div>
      )}
    </Sheet>
  );
}
