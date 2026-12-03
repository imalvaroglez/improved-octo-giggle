// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, screen, within, fireEvent, waitFor, cleanup } from "@testing-library/react";
import { OliviaStorefront } from "./OliviaStorefront";
import { OLIVIA_CONTENT } from "../../lib/oliviaContent";
import { PublicCatalogNotFoundError, PublicCatalogUnpublishedError, PublicProductNotFoundError } from "../../app/firebase/publicCatalog";
import type {
  PublicStore,
  PublicCatalog,
  PublicProductDetail,
} from "../../app/firebase/publicCatalog";
import type { RouteMatch } from "../../lib/router";
import type { Storefront } from "../../types";

// The storefront loads its data from the anonymous public-catalog loaders; the
// tests mock that module (no Firebase in jsdom) with a 3-tier Olivia fixture
// carrying the owner's numbers: Regular $140 / Girly $120 (desde 5) / Iconic
// $90 (desde $1,000 a precio Iconic).
const mocks = vi.hoisted(() => ({
  loadPublicCatalog: vi.fn(),
  // #286: independent store/catalog mocks so race tests can reject each read
  // in a chosen order; the defaults keep deriving from the shared fixture so
  // every existing mockResolvedValue keeps working.
  loadPublicStore: vi.fn(),
  loadPublicCatalogSummary: vi.fn(),
  loadPublicProduct: vi.fn(),
  saveStorefront: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}));
vi.mock("../../design-system", async (importOriginal) => ({
  ...await importOriginal<object>(),
  useToast: () => ({ success: mocks.toastSuccess, error: mocks.toastError, info: vi.fn() }),
}));
vi.mock("../../app/firebase/publicCatalog", () => ({
  loadPublicCatalog: mocks.loadPublicCatalog,
  loadPublicStore: mocks.loadPublicStore,
  loadPublicCatalogSummary: mocks.loadPublicCatalogSummary,
  loadPublicProduct: mocks.loadPublicProduct,
  PublicCatalogNotFoundError: class PublicCatalogNotFoundError extends Error {
    constructor(public slug: string) {
      super(`No hay catálogo público para "${slug}".`);
    }
  },
  PublicCatalogUnpublishedError: class PublicCatalogUnpublishedError extends Error {
    constructor(public slug: string) {
      super(`El catálogo de "${slug}" aún no está publicado.`);
    }
  },
  PublicProductNotFoundError: class PublicProductNotFoundError extends Error {
    constructor(public productSlug: string) {
      super(`No hay producto público para "${productSlug}".`);
      this.name = "PublicProductNotFoundError";
    }
  },
}));

const store: PublicStore = {
  storeId: "store_olivia",
  slug: "olivia",
  name: "Olivia",
  type: "inventory_tiered",
  whatsappPhone: "5213344836691",
  priceTiers: [
    { id: "t_retail", label: "Regular", order: 0 },
    { id: "t_girly", label: "Girly", order: 1, minPieces: 5 },
    { id: "t_iconic", label: "Iconic", order: 2, minAmount: 1000 },
  ],
  defaultTierId: "t_retail",
};

const catalog: PublicCatalog = {
  categories: [{ id: "c1", name: "Anillos", slug: "anillos", sortOrder: 0 }],
  products: [
    { storeId: "store_olivia", storeSlug: "olivia", productSlug: "anillo-blossom", name: "Anillo Blossom", finish: "Dorado", categoryIds: ["c1"], price: 140, prices: { t_retail: 140, t_girly: 120, t_iconic: 90 }, stockSignal: "disponible", sku: "AAN1385" },
    { storeId: "store_olivia", storeSlug: "olivia", productSlug: "aretes-luna", name: "Aretes Luna", finish: "Plateado", categoryIds: ["c1"], price: 120, prices: { t_retail: 120, t_girly: 100, t_iconic: 80 }, stockSignal: "pocas", sku: "OLI-002" },
    { storeId: "store_olivia", storeSlug: "olivia", productSlug: "collar-vega", name: "Collar Vega", price: 200, prices: { t_retail: 200, t_girly: 170, t_iconic: 150 }, stockSignal: "agotado", sku: "OLI-003" },
  ] as PublicCatalog["products"],
};

const detail: PublicProductDetail = {
  storeId: "store_olivia",
  storeSlug: "olivia",
  productSlug: "anillo-blossom",
  name: "Anillo Blossom",
  sku: "AAN1385",
  images: [],
  categories: [],
  price: 140,
  prices: { t_retail: 140, t_girly: 120, t_iconic: 90 },
  stockSignal: "pocas",
};

const storeRoute: RouteMatch = { name: "public_store", params: { slug: "olivia" } };
const productRoute: RouteMatch = {
  name: "public_product",
  params: { slug: "olivia", productSlug: "anillo-blossom" },
};
const categoryRoute: RouteMatch = {
  name: "public_category",
  params: { slug: "olivia", categorySlug: "anillos" },
};

const cartKey = "store-os:cart:olivia";

async function renderStore(editor?: { storeId: string; storefront: Storefront; save: (storeId: string, storefront: Storefront) => Promise<void>; notifySuccess: (message: string) => void; notifyError: (message: string) => void }) {
  const view = render(<OliviaStorefront route={storeRoute} editor={editor} />);
  await screen.findAllByRole("article");
  return view;
}

async function addFromDetail(view: ReturnType<typeof render>, index: number) {
  const product = catalog.products[index];
  mocks.loadPublicProduct.mockResolvedValue({ store, product: { ...detail, ...product, images: [], categories: [] } });
  view.rerender(<OliviaStorefront route={{ name: "public_product", params: { slug: "olivia", productSlug: product.productSlug } }} />);
  fireEvent.click(await screen.findByRole("button", { name: "Agregar al carrito" }));
  expect(screen.getByRole("group", { name: `Cantidad de ${product.name}` })).toHaveTextContent("1");
  view.rerender(<OliviaStorefront route={storeRoute} />);
  await screen.findAllByRole("article");
}

async function openDrawer() {
  fireEvent.click(await screen.findByRole("button", { name: "Abrir pedido" }));
  await screen.findByText("Tu pedido");
}

beforeEach(() => {
  if (typeof globalThis.localStorage === "undefined") {
    const entries = new Map<string, string>();
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
      get length() { return entries.size; },
      clear: () => entries.clear(),
      getItem: (key: string) => entries.get(key) ?? null,
      key: (index: number) => Array.from(entries.keys())[index] ?? null,
      removeItem: (key: string) => entries.delete(key),
      setItem: (key: string, value: string) => entries.set(key, String(value)),
    } });
  }
  localStorage.clear();
  mocks.saveStorefront.mockReset().mockResolvedValue(undefined);
  mocks.toastSuccess.mockReset();
  mocks.toastError.mockReset();
  mocks.loadPublicCatalog.mockReset().mockResolvedValue({ store, catalog });
  // Defaults derive from the shared fixture; race tests override per-call
  // with mockRejectedValueOnce / a deferred mockImplementationOnce (#286).
  mocks.loadPublicStore.mockReset().mockImplementation(async () => (await mocks.loadPublicCatalog()).store);
  mocks.loadPublicCatalogSummary.mockReset().mockImplementation(async () => (await mocks.loadPublicCatalog()).catalog);
  mocks.loadPublicProduct.mockReset().mockResolvedValue({ product: detail, store });
});

// #291: the 'filtra por acabado' flake (2nd CI occurrence) matched a stale
// article from a previous test's mount surviving in document.body — an
// unfiltered grid plus the filtered one. Explicit per-file cleanup makes
// cross-test DOM bleed structurally impossible, whatever made the auto
// cleanup miss once on a loaded CI runner.
afterEach(() => { cleanup(); });

describe("filtro por acabado", () => {
  it("no muestra un selector cuando solo hay un acabado", async () => {
    mocks.loadPublicCatalog.mockResolvedValue({ store, catalog: { ...catalog, products: [catalog.products[0]] } });
    render(<OliviaStorefront route={categoryRoute} />);
    await screen.findByRole("article", { name: "Anillo Blossom" });
    expect(screen.queryByLabelText("Acabado")).toBeNull();
  });

  it("filtra por acabado sin repetirlo en cada tarjeta", async () => {
    // #291: scoped to THIS render's container so a stale mount from another
    // test can never satisfy or defeat the query (the 2nd CI flake signature:
    // the previous test's single-product grid persisting unfiltered).
    const view = render(<OliviaStorefront route={categoryRoute} />);
    const grid = within(view.container);
    await grid.findByRole("article", { name: "Anillo Blossom" });
    expect(grid.getByLabelText("Acabado")).toBeTruthy();
    fireEvent.change(grid.getByLabelText("Acabado"), { target: { value: "plateado" } });
    expect(grid.getByRole("article", { name: "Aretes Luna" })).toBeTruthy();
    // The list re-renders asynchronously after the filter change — wait for the
    // filtered-out card to leave the DOM instead of asserting synchronously.
    // #252: CI runners can take longer than the default 1s to settle that
    // re-render; an explicit generous timeout removes the flake without
    // weakening the assertion.
    await waitFor(() => expect(grid.queryByRole("article", { name: "Anillo Blossom" })).toBeNull(), { timeout: 5000 });
  });
});

describe("#286 la tienda es la señal autoritativa", () => {
  /** Settles when the test decides — controls WHICH read classifies first. */
  function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
  }

  it("catálogo falla primero y la tienda 404a después: gana 'Tienda no encontrada'", async () => {
    const storeRead = deferred<PublicStore>();
    mocks.loadPublicStore.mockImplementationOnce(() => storeRead.promise);
    mocks.loadPublicCatalogSummary.mockRejectedValueOnce(new Error("Firestore REST 503"));
    render(<OliviaStorefront route={storeRoute} />);
    // Interim verdict while the store is still in flight: the catalog spoke.
    expect(await screen.findByText("No se pudo cargar")).toBeTruthy();
    // The store doc settles LAST and overrides — it is the existence signal.
    storeRead.reject(new PublicCatalogNotFoundError("olivia"));
    expect(await screen.findByText("Tienda no encontrada")).toBeTruthy();
    expect(screen.queryByText(/No se pudo cargar/)).toBeNull();
  });

  it("tienda 404a primero: el fallo tardío del catálogo no pisa 'Tienda no encontrada'", async () => {
    mocks.loadPublicStore.mockRejectedValueOnce(new PublicCatalogNotFoundError("olivia"));
    const catalogRead = deferred<PublicCatalog>();
    mocks.loadPublicCatalogSummary.mockImplementationOnce(() => catalogRead.promise);
    render(<OliviaStorefront route={storeRoute} />);
    expect(await screen.findByText("Tienda no encontrada")).toBeTruthy();
    catalogRead.reject(new Error("Firestore REST 503"));
    // A rejection cascade must not flip the verdict back to "failed".
    await waitFor(() => expect(screen.getByText("Tienda no encontrada")).toBeTruthy());
    expect(screen.queryByText(/No se pudo cargar/)).toBeNull();
  });

  it("tienda ok + catálogo sin publicar: mensaje honesto, sin bucle de reintento", async () => {
    mocks.loadPublicCatalogSummary.mockRejectedValueOnce(new PublicCatalogUnpublishedError("olivia"));
    render(<OliviaStorefront route={storeRoute} />);
    expect(await screen.findByText("Catálogo no disponible por ahora")).toBeTruthy();
    expect(screen.getByText(/todavía no publica sus piezas/)).toBeTruthy();
    // A clienta with a fine connection must never read "revisa tu conexión",
    // and an unpublished catalog has nothing to reload.
    expect(screen.queryByText(/Revisa tu conexión/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Reintentar" })).toBeNull();
  });

  it("tienda ok + fallo de red del catálogo: 'No se pudo cargar' CON Reintentar", async () => {
    mocks.loadPublicCatalogSummary.mockRejectedValueOnce(new Error("Firestore REST 503"));
    render(<OliviaStorefront route={storeRoute} />);
    expect(await screen.findByText("No se pudo cargar")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Reintentar" })).toBeTruthy();
  });
});

describe("tarjetas — jerarquía de precios", () => {
  it("muestra un solo precio desde y deja condiciones y selección en el detalle", async () => {
    await renderStore();
    const card = screen.getByRole("article", { name: "Anillo Blossom" });
    expect(within(card).getByText("Desde $90")).toBeTruthy();
    expect(within(card).queryByText("Regular")).toBeNull();
    expect(within(card).queryByText("Girly")).toBeNull();
    expect(within(card).queryByText("Iconic")).toBeNull();
    expect(within(card).queryByRole("button", { name: /precio|Agregar/ })).toBeNull();
    expect(within(card).getByRole("link", { name: "Anillo Blossom" })).toHaveAttribute("href", "/catalogo/olivia/producto/anillo-blossom");
    expect(screen.getAllByText("Precios por nivel. Condiciones en el detalle de cada pieza.")).toHaveLength(1);
  });

  it.each([
    [{ t_retail: 140, t_girly: 140, t_iconic: 140 }, 140, "$140"],
    [{ t_retail: 0, t_girly: 0, t_iconic: 0 }, 0, "$0"],
    [undefined, 140, "$140"],
  ])("no anuncia variación cuando solo hay un importe (%j)", async (prices, price, expected) => {
    mocks.loadPublicCatalog.mockResolvedValue({ store, catalog: { ...catalog, products: [{ ...catalog.products[0], price, prices }] } });
    await renderStore();
    expect(within(screen.getByRole("article")).getByText(expected)).toBeTruthy();
    expect(within(screen.getByRole("article")).queryByText(/Desde/)).toBeNull();
  });

  it("uses the actual lowest public tier for Desde and never invents a missing price", async () => {
    mocks.loadPublicCatalog.mockResolvedValue({ store, catalog: { ...catalog, products: [
      { ...catalog.products[0], prices: { t_retail: 140, t_girly: 80, t_iconic: 90 } },
      { ...catalog.products[1], price: undefined, prices: undefined },
    ] } });
    await renderStore();
    expect(within(screen.getByRole("article", { name: "Anillo Blossom" })).getByText("Desde $80")).toBeTruthy();
    expect(within(screen.getByRole("article", { name: "Aretes Luna" })).getByText("Consultar precio")).toBeTruthy();
  });

  it("shows a lone public tier with its condition instead of inventing a default price", async () => {
    const partial = { ...detail, price: undefined, prices: { t_iconic: 90 } };
    mocks.loadPublicCatalog.mockResolvedValue({ store, catalog: { ...catalog, products: [{ ...catalog.products[0], ...partial }] } });
    const view = await renderStore();
    expect(within(screen.getByRole("article")).getByText("Desde $90")).toBeTruthy();
    mocks.loadPublicProduct.mockResolvedValue({ store, product: partial });
    view.rerender(<OliviaStorefront route={productRoute} />);
    const prices = await screen.findByRole("region", { name: "Precios por pieza" });
    expect(within(prices).getByText("$90")).toBeTruthy();
    expect(within(prices).queryByText("$0")).toBeNull();
    // 1.13.1: la condición del nivel único es visible, sin «?».
    expect(within(prices).getByText("Con beneficio vigente")).toBeTruthy();
  });

  it.each([
    [{ wholesale: 1 }, "Consultar precio"],
    [{ retail: 140, wholesale: 1 }, "$140"],
  ])("retains the explicit legacy retail fallback without showing unconfigured wholesale (%j)", async (prices, expected) => {
    mocks.loadPublicCatalog.mockResolvedValue({ store, catalog: { ...catalog, products: [{ ...catalog.products[0], price: undefined, prices }] } });
    await renderStore();
    const card = screen.getByRole("article");
    expect(within(card).getByText(expected)).toBeTruthy();
    expect(within(card).queryByText("$1")).toBeNull();
  });

});

describe("portada — acceso visual por categoría", () => {
  it("usa la foto configurada y, si falta, la primera foto pública de una pieza", async () => {
    const visualCatalog: PublicCatalog = {
      categories: [
        { id: "c1", name: "Anillos", slug: "anillos", imageUrl: "/anillos-cover.jpg", sortOrder: 0 },
        { id: "c2", name: "Aretes", slug: "aretes", sortOrder: 1 },
        { id: "c3", name: "Collares", slug: "collares", sortOrder: 2 },
      ],
      products: [
        { ...catalog.products[0], categoryIds: ["c1"], images: [{ url: "/pieza-anillo.jpg" }] },
        { ...catalog.products[1], categoryIds: ["c2"], imageUrl: "/pieza-arete.jpg" },
        { ...catalog.products[2], categoryIds: ["c3"] },
      ],
    };
    mocks.loadPublicCatalog.mockResolvedValue({ store, catalog: visualCatalog });
    render(<OliviaStorefront route={storeRoute} />);

    const rings = await screen.findByRole("link", { name: /Anillos.*1 pieza/ });
    expect(rings).toHaveAttribute("href", "/catalogo/olivia/categoria/anillos");
    expect(rings.querySelector("img")).toHaveAttribute("src", "/anillos-cover.jpg");
    const earrings = screen.getByRole("link", { name: /Aretes.*1 pieza/ });
    expect(earrings.querySelector("img")).toHaveAttribute("src", "/pieza-arete.jpg");
    const necklaces = screen.getByRole("link", { name: /Collares.*1 pieza/ });
    expect(within(necklaces).getByRole("img", { name: "Imagen de Collares no disponible" })).toBeTruthy();
  });

  it("omite categorías sin piezas visibles cuando la tienda oculta los agotados", async () => {
    mocks.loadPublicCatalog.mockResolvedValue({
      store: { ...store, storefront: { showSoldOut: false } },
      catalog: {
        categories: [catalog.categories[0], { id: "c3", name: "Collares", slug: "collares", sortOrder: 1 }],
        products: [{ ...catalog.products[0], categoryIds: ["c1"] }, { ...catalog.products[2], categoryIds: ["c3"] }],
      },
    });
    render(<OliviaStorefront route={storeRoute} />);

    expect(await screen.findByRole("link", { name: /Anillos.*1 pieza/ })).toBeTruthy();
    expect(document.querySelector('.olv-category-grid a[href$="collares"]')).toBeNull();
  });
});

describe("edición pública in-place", () => {
  it("does not expose controls to anonymous visitors", async () => {
    await renderStore();
    expect(screen.queryByRole("button", { name: "Editar sitio" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Editar Título principal/ })).toBeNull();
  });

  it("lets only the owner edit, saves the draft and keeps it visible", async () => {
    await renderStore({ storeId: "store_olivia", storefront: { hero: { body: "Antes" } }, save: mocks.saveStorefront, notifySuccess: mocks.toastSuccess, notifyError: mocks.toastError });
    fireEvent.click(await screen.findByRole("button", { name: "Editar sitio" }));
    fireEvent.click(screen.getByRole("button", { name: "Editar Mensaje principal" }));
    fireEvent.change(screen.getByLabelText("Mensaje principal"), { target: { value: "Texto actualizado" } });
    fireEvent.click(screen.getByRole("button", { name: "Listo" }));
    fireEvent.click(screen.getByRole("button", { name: /^Guardar$/ }));

    await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalledWith("Sitio público actualizado"));
    expect(mocks.saveStorefront).toHaveBeenCalledWith("store_olivia", expect.objectContaining({ hero: { body: "Texto actualizado" } }));
    expect(screen.getByText("Texto actualizado")).toBeTruthy();
    expect(mocks.toastError).not.toHaveBeenCalled();
  });

  it("keeps the draft visible after a failed save and allows retry", async () => {
    mocks.saveStorefront.mockRejectedValueOnce(new Error("offline"));
    await renderStore({ storeId: "store_olivia", storefront: {}, save: mocks.saveStorefront, notifySuccess: mocks.toastSuccess, notifyError: mocks.toastError });
    fireEvent.click(await screen.findByRole("button", { name: "Editar sitio" }));
    fireEvent.click(screen.getByRole("button", { name: "Editar Mensaje principal" }));
    fireEvent.change(screen.getByLabelText("Mensaje principal"), { target: { value: "Texto pendiente" } });
    fireEvent.click(screen.getByRole("button", { name: "Listo" }));
    fireEvent.click(screen.getByRole("button", { name: /^Guardar$/ }));
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalled());
    expect(screen.getByText("Texto pendiente")).toBeTruthy();
    expect(screen.getByText("Estás editando tu sitio público")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /^Guardar$/ }));
    await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalledWith("Sitio público actualizado"));
  });

  // #332 (1.13.1): Fer's reported flow — open Editar sitio, find the delivery
  // controls, change both texts. Clearing must travel as "" so the save can
  // delete the remote field; undefined would resurrect the old value.
  it("edita entregas y horarios; borrar viaja como \"\", y horarios vacíos no se publican", async () => {
    await renderStore({ storeId: "store_olivia", storefront: { shipping: "Envíos viejos", hours: "Lunes a viernes", notice: "Aviso viejo" }, save: mocks.saveStorefront, notifySuccess: mocks.toastSuccess, notifyError: mocks.toastError });
    fireEvent.click(await screen.findByRole("button", { name: "Editar sitio" }));

    fireEvent.click(screen.getByRole("button", { name: "Editar Entregas y envíos" }));
    fireEvent.change(screen.getByLabelText("Entregas y envíos"), { target: { value: "Entregas en punto medio" } });
    fireEvent.click(screen.getByRole("button", { name: "Listo" }));
    fireEvent.click(screen.getByRole("button", { name: "Editar Horarios" }));
    fireEvent.change(screen.getByLabelText("Horarios"), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Listo" }));
    fireEvent.click(screen.getByRole("button", { name: "Editar Aviso" }));
    fireEvent.change(screen.getByLabelText("Aviso"), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Listo" }));

    fireEvent.click(screen.getByRole("button", { name: /^Guardar$/ }));
    await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalledWith("Sitio público actualizado"));
    expect(mocks.saveStorefront).toHaveBeenCalledWith("store_olivia", expect.objectContaining({
      shipping: "Entregas en punto medio",
      hours: "", // nunca undefined: el guardado debe poder borrar el campo
      notice: "", // ídem Aviso — la aceptación de la spec es por campo (#332)
    }));
    expect(screen.getByText("Entregas en punto medio")).toBeTruthy();
    expect(screen.queryByText(/Horarios:/)).toBeNull(); // vacío → no se publica
  });
});

describe("carrito del storefront — acumular y pedir", () => {
  it("agrega desde detalles, muestra el contador y arma UN mensaje con todas las líneas", async () => {
    const view = await renderStore();
    expect(screen.getByRole("img", { name: "Logo de Olivia" })).toHaveAttribute("src", expect.stringMatching(/^\/images\/olivia-logo\.png\?v=/));
    expect(screen.getByText("Quedan pocas")).toBeTruthy();
    expect(screen.getByText("Agotado")).toBeTruthy();
    await addFromDetail(view, 0);
    expect(screen.getByRole("status")).toHaveTextContent("Agregado a tu pedido");
    await addFromDetail(view, 1);

    const open = screen.getByRole("button", { name: "Abrir pedido" });
    expect(open.textContent).toContain("2");
    expect(open.textContent).toContain("Ver pedido");

    await openDrawer();
    const list = screen.getByRole("list");
    expect(within(list).getByText("Anillo Blossom")).toBeTruthy();
    expect(within(list).getByText("Aretes Luna")).toBeTruthy();
    expect(within(list).getAllByText("Precio por pieza")).toHaveLength(2);
    expect(within(list).getAllByText("Subtotal")).toHaveLength(2);
    // 1.13.1: las líneas muestran centavos, igual que el titular.
    expect(within(list).getAllByText("$140.00")).toHaveLength(2);
    expect(within(list).getAllByText("$120.00")).toHaveLength(2);

    const send = screen.getByRole("link", { name: "Enviar solicitud por WhatsApp" }) as HTMLAnchorElement;
    expect(send.href).toContain("wa.me/5213344836691");
    const text = decodeURIComponent(send.href.split("text=")[1]);
    expect(text).toContain("Pedido:");
    expect(text).toContain("• 1× Anillo Blossom");
    expect(text).toContain("• 1× Aretes Luna");
    expect(text).not.toContain("AAN1385");
    expect(text).not.toContain("OLI-002");
    expect(text).toContain("/catalogo/olivia");
    // #305: dos cifras etiquetadas como estimación; ambas piezas comparten la
    // única categoría del fixture → sin encabezado de grupo.
    expect(text).toContain("*2 piezas en total*");
    expect(text).toContain("Subtotal estimado - precio Regular: $260.00 MXN");
    expect(text).toContain("¿Eres Iconic? Subtotal estimado: $170.00 MXN"); // 90 + 80
    expect(text).toContain("sujetos a confirmación");

    // 1.13.1: un solo aviso común junto a los estimados, nada repetido bajo
    // la acción; nombre sin etiqueta visual pero con nombre accesible.
    const dialog = screen.getByRole("dialog", { name: "Tu pedido" });
    expect(within(dialog).getAllByText(/Los precios son estimados\./)).toHaveLength(1);
    expect(within(dialog).getByText(/Tu selección no reserva las piezas/)).toBeTruthy();
    expect(within(dialog).queryByText(/Enviar tu selección no confirma ni reserva/)).toBeNull();
    const nameField = within(dialog).getByLabelText("Tu nombre");
    expect(nameField).toHaveAttribute("placeholder", "Escribe tu nombre para identificarte");
  });

  it("stepper ± actualiza líneas y reduce a cero para quitar", async () => {
    const view = await renderStore();
    await addFromDetail(view, 0);
    await openDrawer();

    const list = screen.getByRole("list");
    const row = within(list).getByText("Anillo Blossom").closest("li")!;
    fireEvent.click(within(row).getByRole("button", { name: "Sumar una pieza de Anillo Blossom" }));
    expect(within(row).getByText("2")).toBeTruthy();
    expect(within(screen.getByRole("dialog", { name: "Tu pedido" })).getByText("2 piezas")).toBeTruthy();
    expect(within(row).queryByRole("button", { name: "Quitar" })).toBeNull();

    fireEvent.click(within(row).getByRole("button", { name: "Restar una pieza de Anillo Blossom" }));
    fireEvent.click(within(row).getByRole("button", { name: "Restar una pieza de Anillo Blossom" }));
    expect(screen.getByText("Tu pedido está vacío")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Abrir pedido" })).toBeNull();
  });

  it("el carrito sobrevive la recarga (localStorage por tienda)", async () => {
    const first = await renderStore();
    await addFromDetail(first, 0);
    first.unmount();

    render(<OliviaStorefront route={storeRoute} />);
    const open = await screen.findByRole("button", { name: "Abrir pedido" });
    expect(open.textContent).toContain("1");
    expect(JSON.parse(localStorage.getItem(cartKey)!).lines).toHaveLength(1);
  });
});

describe("carrito — leyendas de stock (señal gruesa, nunca cifras)", () => {
  it("pocas → invitación a ordenar; agotado → sobre pedido en la línea del mensaje", async () => {
    const view = await renderStore();
    await addFromDetail(view, 1); // Aretes Luna: low stock
    await addFromDetail(view, 2); // Collar Vega: sold out
    await openDrawer();

    expect(screen.getByText(/Quedan pocas — tu pedido puede reabastecerse/)).toBeTruthy();
    expect(screen.getByText(/Se puede hacer sobre pedido/)).toBeTruthy();

    const send = screen.getByRole("link", { name: "Enviar solicitud por WhatsApp" }) as HTMLAnchorElement;
    const text = decodeURIComponent(send.href.split("text=")[1]);
    expect(text).toContain("• 1× Collar Vega — sobre pedido");
    expect(text).toContain("• 1× Aretes Luna\n");
    expect(text).not.toContain("OLI-003");
    expect(text).not.toContain("OLI-002");
  });
});

describe("carrito — progreso hacia Iconic", () => {
  async function openWithQuantity(qty: number) {
    localStorage.setItem(cartKey, JSON.stringify({
      v: 1,
      lines: [{ productSlug: "anillo-blossom", name: "Anillo Blossom", sku: "AAN1385", qty }],
    }));
    await renderStore();
    await openDrawer();
  }

  it("#437 collar SOLO con precio Iconic: el estimado Iconic y el faltante sobreviven por debajo del mínimo", async () => {
    // Solo precio Iconic $70; Regular/Girly ausentes (el caso real del collar).
    mocks.loadPublicCatalog.mockResolvedValue({
      store,
      catalog: { ...catalog, products: [{ ...catalog.products[0], prices: { t_iconic: 70 } }] },
    });
    await openWithQuantity(15);
    // 15 piezas: califica — fila Iconic activa con $1,050; las tarifas sin precio «Por confirmar».
    expect(screen.getByText("Piezas totales")).toBeTruthy();
    expect(screen.getByText("Subtotal Iconic")).toBeTruthy();
    expect(screen.getByText("$1,050.00 MXN")).toBeTruthy();
    expect(screen.getAllByText("Por confirmar").length).toBe(2);
    // 14 piezas: $980 — NO califica, pero el estimado Iconic permanece y su «?» dice cuánto falta.
    const row = within(screen.getByRole("list")).getByText("Anillo Blossom").closest("li")!;
    fireEvent.click(within(row).getByRole("button", { name: "Restar una pieza de Anillo Blossom" }));
    await waitFor(() => {
      expect(screen.getByText("$980.00 MXN")).toBeTruthy();
    });
    fireEvent.click(screen.getByRole("button", { name: /Ayuda sobre Iconic/i }));
    expect(screen.getByText(/Agrega \$20 más en productos a precio Iconic para alcanzar los \$1,000/)).toBeTruthy();
    // La línea sigue costando lo que cuesta: $70 la pieza.
    expect(within(row).getByText("$70.00")).toBeTruthy();
    // Volver a 15: $1,050 de nuevo y la ayuda desaparece (alcanzado).
    fireEvent.click(within(row).getByRole("button", { name: "Sumar una pieza de Anillo Blossom" }));
    await waitFor(() => {
      expect(screen.getByText("$1,050.00 MXN")).toBeTruthy();
      expect(screen.queryByText(/Agrega \$20 más/)).toBeNull();
    });
  });

  it("#442 muestra las tres filas de subtotal alineadas; la activa resaltada y las anteriores tachadas", async () => {
    // Huggies Mezcal Gold del ejemplo: 1 pieza Regular $105 / Girly $70 (desde 5) / Iconic $45 (desde $1,000).
    const prices = { t_retail: 105, t_girly: 70, t_iconic: 45 };
    mocks.loadPublicCatalog.mockResolvedValue({
      store,
      catalog: { ...catalog, products: [{ ...catalog.products[0], prices }] },
    });
    await openWithQuantity(1);
    // Encabezado del resumen con el total de piezas.
    expect(screen.getByText("Piezas totales")).toBeTruthy();
    // Las tres filas en orden.
    expect(screen.getByText("Subtotal Regular")).toBeTruthy();
    expect(screen.getByText("Subtotal Girly")).toBeTruthy();
    expect(screen.getByText("Subtotal Iconic")).toBeTruthy();
    // Importes alineados: Regular activo $105; los otros calculables.
    expect(screen.getByText("$105.00 MXN")).toBeTruthy();
    expect(screen.getByText("$70.00 MXN")).toBeTruthy();
    expect(screen.getByText("$45.00 MXN")).toBeTruthy();
    // La fila activa (Regular) lleva el estilo de resaltado vino.
    const active = screen.getByText("Subtotal Regular").closest("div")!.parentElement!
    expect(active.className).toContain("olv-tier-active");
  });

  it("#442 ayuda «?» por tarifa posterior: piezas para Girly y monto para Iconic; se actualiza y cierra al alcanzar", async () => {
    const prices = { t_retail: 105, t_girly: 70, t_iconic: 45 };
    mocks.loadPublicCatalog.mockResolvedValue({
      store,
      catalog: { ...catalog, products: [{ ...catalog.products[0], prices }] },
    });
    await openWithQuantity(1);
    // Girly: faltan 4 piezas.
    fireEvent.click(screen.getByRole("button", { name: /Ayuda sobre Girly/i }));
    expect(screen.getByText(/Agrega 4 piezas más para desbloquear este precio/)).toBeTruthy();
    // Iconic: faltan $955 a precio Iconic para $1,000 (texto literal del contrato).
    fireEvent.click(screen.getByRole("button", { name: /Ayuda sobre Iconic/i }));
    expect(screen.getByText(/Agrega \$955 más en productos a precio Iconic para alcanzar los \$1,000 y desbloquear este nivel de precios/)).toBeTruthy();
    // Una ayuda abierta a la vez.
    expect(screen.queryByText(/Agrega 4 piezas más/)).toBeNull();
    // Al sumar 4 piezas (5 total) Girly se alcanza: la ayuda de piezas desaparece.
    for (let i = 0; i < 4; i++) {
      const row = within(screen.getByRole("list")).getByText("Anillo Blossom").closest("li")!;
      fireEvent.click(within(row).getByRole("button", { name: "Sumar una pieza de Anillo Blossom" }));
    }
    await screen.findByText(/Agrega \$775 más en productos a precio Iconic/); // 5 × $45 = $225 → faltan $775
  });

  it("#442 un precio ausente por tarifa muestra «Por confirmar» y conserva las demás cifras", async () => {
    const prices = { t_retail: 300, t_girly: 250, t_iconic: 45 }; // sin t_iconic en una pieza
    mocks.loadPublicCatalog.mockResolvedValue({
      store,
      catalog: {
        ...catalog,
        products: [
          { ...catalog.products[0], prices },
          { ...catalog.products[1], prices: { t_retail: 300, t_girly: 250 } }, // sin Iconic
        ],
      },
    });
    localStorage.setItem(cartKey, JSON.stringify({
      v: 1,
      lines: [
        { productSlug: "anillo-blossom", name: "Anillo Blossom", sku: "AAN1385", qty: 1 },
        { productSlug: "aretes-luna", name: "Aretes Luna", sku: "OLI-002", qty: 1 },
      ],
    }));
    await renderStore();
    await openDrawer();
    expect(screen.getByText("Subtotal Regular")).toBeTruthy();
    expect(screen.getByText("$600.00 MXN")).toBeTruthy();
    const iconicRow = screen.getByText("Subtotal Iconic").closest("div");
    expect(iconicRow?.textContent).toContain("Por confirmar");
  });

  it("reproduce los casos exactos del collar del PO (#420): 4 y 5 piezas", async () => {
    // Collar del PO: Regular $150 / Girly $100 (desde 5) / Iconic $70.
    const collarPrices = { t_retail: 150, t_girly: 100, t_iconic: 70 };
    mocks.loadPublicCatalog.mockResolvedValue({
      store,
      catalog: { ...catalog, products: [{ ...catalog.products[0], prices: collarPrices }] },
    });
    await openWithQuantity(4);
    expect(screen.getByText("Subtotal Regular")).toBeTruthy();
    expect(screen.getByText("$600.00 MXN")).toBeTruthy();
    expect(screen.getByText("Subtotal Iconic")).toBeTruthy();
    expect(screen.getByText("$280.00 MXN")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Ayuda sobre Iconic/i }));
    expect(screen.getByText(/Agrega \$720 más en productos a precio Iconic/)).toBeTruthy();
    const row = within(screen.getByRole("list")).getByText("Anillo Blossom").closest("li")!;
    fireEvent.click(within(row).getByRole("button", { name: "Sumar una pieza de Anillo Blossom" }));
    expect(await screen.findByText("Subtotal Girly")).toBeTruthy();
    expect(screen.getByText("$500.00 MXN")).toBeTruthy();
    expect(screen.getByText("Subtotal Iconic")).toBeTruthy();
    expect(screen.getByText("$350.00 MXN")).toBeTruthy();
  });

  it("casos exactos del collar (#420): 15 piezas a precio Iconic; al quitar una, vuelve Girly", async () => {    const collarPrices = { t_retail: 150, t_girly: 100, t_iconic: 70 };
    mocks.loadPublicCatalog.mockResolvedValue({
      store,
      catalog: { ...catalog, products: [{ ...catalog.products[0], prices: collarPrices }] },
    });
    await openWithQuantity(15);
    expect(screen.getByText("Subtotal Iconic")).toBeTruthy();
    expect(screen.getByText("$1,050.00 MXN")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Ayuda sobre Iconic/i })).toBeNull();
    expect(screen.queryByText(/Te faltan/)).toBeNull();
    const send = screen.getByRole("link", { name: "Enviar solicitud por WhatsApp" }) as HTMLAnchorElement;
    const text = decodeURIComponent(send.href.split("text=")[1]);
    expect(text).toContain("Subtotal estimado - precio Iconic: $1,050.00 MXN");
    expect(text).not.toContain("¿Eres");
    const row = within(screen.getByRole("list")).getByText("Anillo Blossom").closest("li")!;
    fireEvent.click(within(row).getByRole("button", { name: "Restar una pieza de Anillo Blossom" }));
    expect(await screen.findByText("Subtotal Girly")).toBeTruthy();
    expect(screen.getByText("$1,400.00 MXN")).toBeTruthy();
    expect(screen.getByText("Subtotal Iconic")).toBeTruthy();
    expect(screen.getByText("$980.00 MXN")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Ayuda sobre Iconic/i }));
    expect(screen.getByText(/Agrega \$20 más en productos a precio Iconic/)).toBeTruthy();
  });

  it("segunda fila en «Por confirmar» y sin aviso cuando falta un precio Iconic (#420)", async () => {
    // Catálogo sin precio Iconic para la pieza: la fila existe (hay tarifa
    // visible) pero el importe no se puede calcular ni viajar a WhatsApp.
    mocks.loadPublicCatalog.mockResolvedValue({
      store,
      catalog: { ...catalog, products: [{ ...catalog.products[0], prices: { t_retail: 150, t_girly: 100 } }] },
    });
    await openWithQuantity(5);
    expect(screen.getByText("Subtotal Girly")).toBeTruthy();
    expect(screen.getByText("$500.00 MXN")).toBeTruthy();
    expect(screen.getByText("Subtotal Iconic")).toBeTruthy();
    expect(screen.getByText("Por confirmar")).toBeTruthy();
    expect(screen.queryByText(/Te faltan/)).toBeNull();
    const send = screen.getByRole("link", { name: "Enviar solicitud por WhatsApp" }) as HTMLAnchorElement;
    const text = decodeURIComponent(send.href.split("text=")[1]);
    expect(text).toContain("Subtotal estimado - precio Girly: $500.00 MXN");
    expect(text).not.toContain("Iconic");
    expect(text).not.toContain("¿Eres");
  });

  it("muestra el acumulado Regular y el equivalente Iconic antes de cinco piezas", async () => {
    await openWithQuantity(4);
    expect(screen.getByText("Subtotal Regular")).toBeTruthy();
    expect(screen.getByText("$560.00 MXN")).toBeTruthy();
    expect(screen.getByText("Subtotal Iconic")).toBeTruthy();
    expect(screen.getByText("$360.00 MXN")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Ayuda sobre Iconic/i }));
    expect(screen.getByText(/Agrega \$640 más en productos a precio Iconic/)).toBeTruthy();
    const row = within(screen.getByRole("list")).getByText("Anillo Blossom").closest("li")!;
    fireEvent.click(within(row).getByRole("button", { name: "Sumar una pieza de Anillo Blossom" }));
    expect(await screen.findByText("Subtotal Girly")).toBeTruthy();
    expect(screen.getByText("$600.00 MXN")).toBeTruthy();
    expect(screen.getByText("$450.00 MXN")).toBeTruthy();
  });

  it("no oculta Iconic cuando Girly supera $1,000 y muestra cuánto falta", async () => {
    await openWithQuantity(10);
    expect(screen.getByText("Subtotal Girly")).toBeTruthy();
    expect(screen.getByText("$1,200.00 MXN")).toBeTruthy();
    expect(screen.getByText("$900.00 MXN")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Ayuda sobre Iconic/i }));
    expect(screen.getByText(/Agrega \$100 más en productos a precio Iconic/)).toBeTruthy();
  });

  it("alcanza Iconic al agregar piezas y recupera Girly al quitarlas", async () => {
    await openWithQuantity(11);
    const row = within(screen.getByRole("list")).getByText("Anillo Blossom").closest("li")!;
    fireEvent.click(within(row).getByRole("button", { name: "Sumar una pieza de Anillo Blossom" }));
    expect(await screen.findByText("$1,080.00 MXN")).toBeTruthy();
    expect(screen.getByText("Subtotal Iconic")).toBeTruthy();
    expect(screen.queryByText("Subtotal estimado - precio Girly")).toBeNull();
    expect(screen.queryByText(/Te faltan/)).toBeNull();
    expect(within(row).getByText("$90.00")).toBeTruthy();
    expect(within(row).getByText("$1,080.00")).toBeTruthy();
    const send = screen.getByRole("link", { name: "Enviar solicitud por WhatsApp" }) as HTMLAnchorElement;
    const text = decodeURIComponent(send.href.split("text=")[1]);
    expect(text).toContain("Subtotal estimado - precio Iconic: $1,080.00 MXN");
    expect(text).not.toContain("Girly");
    fireEvent.click(within(row).getByRole("button", { name: "Restar una pieza de Anillo Blossom" }));
    expect(await screen.findByText("Subtotal Girly")).toBeTruthy();
    expect(screen.getByText("$990.00 MXN")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Ayuda sobre Iconic/i }));
    expect(screen.getByText(/Agrega \$10 más en productos a precio Iconic/)).toBeTruthy();
  });
});

describe("detalle de producto — precios por tier", () => {
  it("destaca Iconic y explica los tres niveles", async () => {
    render(<OliviaStorefront route={productRoute} />);
    expect(await screen.findByText("Anillo Blossom")).toBeTruthy();
    const prices = screen.getByRole("region", { name: "Precios por pieza" });
    expect(screen.getByText("Precio por pieza")).toBeTruthy();
    // 1.13.1: sin «?», sin ayuda flotante, sin title duplicado — la condición
    // es texto visible en la tercera columna de cada fila.
    expect(prices.querySelectorAll(".price-help-wrap")).toHaveLength(0);
    expect(screen.queryByRole("button", { name: /Cómo se obtiene/ })).toBeNull();
    expect(within(prices).queryByTitle(/Obtén el mejor precio/)).toBeNull();
    expect(within(prices).getByText("Desde 5 piezas")).toBeTruthy();
    expect(within(prices).getByText("Con beneficio vigente")).toBeTruthy();
    // Cada fila: nivel + importe + condición; Regular sin requisito deja la
    // tercera celda vacía.
    const rows = Array.from(prices.querySelectorAll(".olv-price-row"));
    expect(rows.map((row) => row.querySelector("dt")?.textContent?.trim())).toEqual(["Regular", "Girly", "Iconic"]);
    expect(rows[0].querySelector(".olv-price-row-amount")).toHaveTextContent("$140");
    expect(rows[0].querySelector(".olv-price-row-condition")).toHaveTextContent("");
    expect(rows[1].querySelector(".olv-price-row-amount")).toHaveTextContent("$120");
    expect(rows[1].querySelector(".olv-price-row-condition")).toHaveTextContent("Desde 5 piezas");
    expect(rows[2].querySelector(".olv-price-row-amount")).toHaveTextContent("$90");
    expect(rows[2].querySelector(".olv-price-row-condition")).toHaveTextContent("Con beneficio vigente");
    expect(prices.querySelector(".olv-price-row--featured")).toHaveTextContent("Iconic");
    // El ahorro de Iconic no promete desbloqueo por agregar piezas.
    expect(within(prices).getByText("Hasta $50 menos por pieza con beneficio vigente")).toBeTruthy();
    // Agregar al carrito desde el detalle.
    fireEvent.click(screen.getByRole("button", { name: "Agregar al carrito" }));
    expect(screen.getByRole("button", { name: "Abrir pedido" }).textContent).toContain("1");
    expect(screen.getByRole("group", { name: "Cantidad de Anillo Blossom" })).toHaveTextContent("1");
  });

  it("cae al precio único cuando la proyección está estancada (sin tiers)", async () => {
    mocks.loadPublicProduct.mockResolvedValue({
      product: { ...detail, prices: undefined },
      store: { ...store, priceTiers: null, defaultTierId: null },
    });
    render(<OliviaStorefront route={productRoute} />);
    expect(await screen.findByText("$140")).toBeTruthy();
    expect(screen.queryByText("desde 5 piezas")).toBeNull();
  });

  it("hidrata y conserva un carrito antiguo de varias líneas al entrar por detalle", async () => {
    localStorage.setItem(cartKey, JSON.stringify({
      v: 1,
      lines: [
        { productSlug: "anillo-blossom", name: "Anillo Blossom", sku: "AAN1385", qty: 4 },
        { productSlug: "aretes-luna", name: "Aretes Luna", sku: "OLI-002", qty: 1 },
      ],
    }));

    render(<OliviaStorefront route={productRoute} />);
    expect(await screen.findByText("Anillo Blossom")).toBeTruthy();
    await openDrawer();

    const list = screen.getByRole("list");
    expect(within(list).getByText("Anillo Blossom")).toBeTruthy();
    expect(within(list).getByText("Aretes Luna")).toBeTruthy();
    // #305: 5 piezas hidratadas → habitual Girly $580; fila Iconic visible (< $1,000).
    expect(screen.getByText("$580.00 MXN")).toBeTruthy();
    expect(screen.getByText("Subtotal Iconic")).toBeTruthy();
    expect(screen.getByText("$440.00 MXN")).toBeTruthy(); // 4×90 + 1×80
  });
});

describe("editorial catalog", () => {
  it.each(["", undefined])("respects an explicitly empty hero body (%s) while retaining SEO fallback", async (body) => {
    mocks.loadPublicCatalog.mockResolvedValue({
      store: { ...store, storefront: { hero: { body } } },
      catalog,
    });
    await renderStore();
    const intro = document.querySelector(".olv-intro");
    if (body === "") expect(intro).toBeNull();
    else expect(intro).toHaveTextContent(OLIVIA_CONTENT.hero!.body!);
    expect(document.querySelector('meta[name="description"]')).toHaveAttribute("content", OLIVIA_CONTENT.hero!.body);
  });

  it("conserva el logo en portada y reemplaza solo el título de marca duplicado", async () => {
    mocks.loadPublicCatalog.mockResolvedValue({
      store: { ...store, storefront: { hero: { heading: "Olivia", body: "Una selección para ti." } } },
      catalog,
    });
    const view = render(<OliviaStorefront route={storeRoute} />);
    await screen.findAllByRole("article");

    expect(screen.getByRole("heading", { name: "Tu nueva pieza favorita está aquí" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Olivia" })).toBeNull();
    expect(screen.getByRole("img", { name: "Logo de Olivia" }).closest(".olv-header-inner")).toHaveClass("olv-header-inner--home");

    view.rerender(<OliviaStorefront route={categoryRoute} />);
    expect(screen.getByRole("img", { name: "Logo de Olivia" }).closest(".olv-header-inner")).not.toHaveClass("olv-header-inner--home");
  });

  it("conserva el título personalizado del editor", async () => {
    mocks.loadPublicCatalog.mockResolvedValue({
      store: { ...store, storefront: { hero: { heading: "Nueva colección", body: "Una selección para ti." } } },
      catalog,
    });
    await renderStore();
    expect(screen.getByRole("heading", { name: "Nueva colección" })).toBeTruthy();
  });

  it("1.13.1 el pie muestra el logo (respaldo transparente; logoUrl configurado gana) y conserva sus enlaces", async () => {
    const view = await renderStore();
    const footer = document.querySelector(".olv-footer") as HTMLElement;
    const fallback = within(footer).getByRole("img", { name: "Olivia" }) as HTMLImageElement;
    expect(fallback).toHaveAttribute("src", expect.stringMatching(/^\/images\/olivia-logo\.png\?v=/));
    expect(fallback).toHaveClass("olv-footer-logo");
    // Enlaces vigentes del pie: WhatsApp, Explora y Entregas y atención.
    expect(within(footer).getByRole("link", { name: /Hablemos por WhatsApp/ })).toBeTruthy();
    expect(within(footer).getByRole("heading", { name: "Explora" })).toBeTruthy();
    expect(within(footer).getByRole("heading", { name: "Entregas y atención" })).toBeTruthy();

    view.unmount();
    mocks.loadPublicCatalog.mockResolvedValue({
      store: { ...store, storefront: { logoUrl: "https://storage.example/logo.png" } },
      catalog,
    });
    render(<OliviaStorefront route={storeRoute} />);
    await screen.findAllByRole("article");
    const configured = within(document.querySelector(".olv-footer") as HTMLElement).getByRole("img", { name: "Olivia" }) as HTMLImageElement;
    expect(configured).toHaveAttribute("src", "https://storage.example/logo.png");
  });

  it("searches names/keys, sorts, and never duplicates featured/new products", async () => {
    mocks.loadPublicCatalog.mockResolvedValue({ store, catalog: { ...catalog, products: catalog.products.map((p) => ({ ...p, price: undefined, isFeatured: true, isNew: true })) } });
    await renderStore();
    expect(screen.getAllByRole("article")).toHaveLength(3);
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "aan1385" } });
    expect(screen.getAllByRole("article")).toHaveLength(1);
    expect(screen.getByRole("article")).toHaveAccessibleName("Anillo Blossom");
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "no existe" } });
    expect(screen.getByText("No encontramos piezas con estos filtros")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Limpiar filtros" }));
    fireEvent.change(screen.getByLabelText("Ordenar por"), { target: { value: "price-asc" } });
    expect(screen.getAllByRole("article")[0]).toHaveAccessibleName("Aretes Luna");
    // Progressive load: one store read + one catalog read (the mock backs both).
    expect(mocks.loadPublicCatalog).toHaveBeenCalledTimes(2);
  });

  it("changes card photos by arrows/swipe without navigating or adding, then reuses the loaded catalog for detail", async () => {
    mocks.loadPublicCatalog.mockResolvedValue({ store, catalog: { ...catalog, products: [{ ...catalog.products[0], images: [{ url: "/one.jpg" }, { url: "/two.jpg" }] }] } });
    const view = render(<OliviaStorefront route={storeRoute} />);
    const next = await screen.findByRole("button", { name: "Foto siguiente de Anillo Blossom" });
    expect(screen.getByRole("img", { name: "Anillo Blossom" })).toHaveAttribute("src", "/one.jpg");
    fireEvent.click(next);
    expect(screen.getByRole("img", { name: "Anillo Blossom" })).toHaveAttribute("src", "/two.jpg");
    expect(screen.getByRole("img", { name: "Anillo Blossom" })).toHaveClass("olv-photo-image");
    const photo = screen.getByRole("img", { name: "Anillo Blossom" }).closest(".olv-photo")!;
    fireEvent.touchStart(photo, { touches: [{ clientX: 200, clientY: 100 }] });
    fireEvent.touchEnd(photo, { changedTouches: [{ clientX: 100, clientY: 105 }] });
    expect(screen.getByRole("img", { name: "Anillo Blossom" })).toHaveAttribute("src", "/one.jpg");
    expect(screen.queryByRole("button", { name: "Abrir pedido" })).toBeNull();
    expect(mocks.loadPublicProduct).not.toHaveBeenCalled();
    view.rerender(<OliviaStorefront route={productRoute} />);
    await screen.findByRole("heading", { name: "Anillo Blossom" });
    // Progressive load: one store read + one catalog read (the mock backs both).
    expect(mocks.loadPublicCatalog).toHaveBeenCalledTimes(2);
    expect(mocks.loadPublicProduct).toHaveBeenCalledWith("olivia", "anillo-blossom", store);
  });

  it("keeps legacy images and hides the home banner on category routes", async () => {
    mocks.loadPublicCatalog.mockResolvedValue({ store: { ...store, storefront: { hero: { imageUrl: "/banner.jpg", mobileImageUrl: "/mobile.jpg", imageAlt: "Temporada Olivia" } } }, catalog: { ...catalog, products: [{ ...catalog.products[0], imageUrl: "/legacy.jpg", categoryIds: ["c1"] }] } });
    const view = render(<OliviaStorefront route={storeRoute} />);
    expect(await screen.findByRole("img", { name: "Temporada Olivia" })).toHaveAttribute("src", "/banner.jpg");
    expect(screen.getByRole("img", { name: "Anillo Blossom" })).toHaveAttribute("src", "/legacy.jpg");
    view.rerender(<OliviaStorefront route={{ name: "public_category", params: { slug: "olivia", categorySlug: "anillos" } }} />);
    expect(screen.queryByRole("img", { name: "Temporada Olivia" })).toBeNull();
    expect(screen.getAllByRole("article")).toHaveLength(1);
    // Progressive load: one store read + one catalog read (the mock backs both).
    expect(mocks.loadPublicCatalog).toHaveBeenCalledTimes(2);
  });
});

describe("#359 logo por omisión con URL versionada", () => {
  it("sin logo configurado, el logo por omisión viaja versionado por build (cambia en cada despliegue)", async () => {
    // Sin sf.logoUrl: el activo local por omisión con ?v=<build> — un navegador
    // que tenga la imagen anterior en caché la revalida porque la URL cambia.
    const view = await renderStore();
    const img = await screen.findByAltText("Logo de Olivia");
    expect(img.getAttribute("src")).toMatch(/^\/images\/olivia-logo\.png\?v=/);
    view.unmount();
  });

  it("el logo PROPIO de la tienda se usa tal cual (cada tienda con su logo)", async () => {
    mocks.loadPublicStore.mockResolvedValueOnce({
      ...store,
      storefront: { logoUrl: "https://firebasestorage.example/storefront/s1/brand-abc.jpg" },
    } as never);
    const view = await renderStore();
    const img = await screen.findByAltText("Logo de Olivia");
    expect(img.getAttribute("src")).toBe("https://firebasestorage.example/storefront/s1/brand-abc.jpg");
    view.unmount();
  });
});

describe("#461 enlace público de ficha absorbida", () => {
  it("explica que la ficha retirada ya no está disponible y conserva la ruta", async () => {
    mocks.loadPublicProduct.mockRejectedValue(new PublicProductNotFoundError("anillo-origen"));
    render(<OliviaStorefront route={{ name: "public_product", params: { slug: "olivia", productSlug: "anillo-origen" } }} />);

    expect(await screen.findByText("Esta pieza ya no está disponible")).toBeTruthy();
    expect(mocks.loadPublicProduct).toHaveBeenCalledWith("olivia", "anillo-origen", store);
    expect(screen.getByRole("link", { name: "Volver al catálogo" }).getAttribute("href")).toBe("/catalogo/olivia");
  });
});

describe("carrito — filas por tarifa (#442, revisión)", () => {
  it("la ayuda «?» solo en tarifas POSTERIORES a la activa: una tachada nunca invita a peor precio", async () => {
    // H-2: 3 piezas R$500/G$400/I$350 → Iconic califica ($1,050 ≥ $1,000) y es
    // la activa; Girly queda tachada — no debe ofrecer «?» («agrega 2 piezas»
    // sugeriría desbloquear un precio PEOR que el vigente).
    const prices = { t_retail: 500, t_girly: 400, t_iconic: 350 };
    mocks.loadPublicCatalog.mockResolvedValue({
      store,
      catalog: { ...catalog, products: [{ ...catalog.products[0], prices }] },
    });
    localStorage.setItem(cartKey, JSON.stringify({
      v: 1,
      lines: [{ productSlug: "anillo-blossom", name: "Anillo Blossom", sku: "AAN1385", qty: 3 }],
    }));
    await renderStore();
    await openDrawer();
    const active = screen.getByText("Subtotal Iconic").closest("div")!.parentElement!;
    expect(active.className).toContain("olv-tier-active");
    expect(screen.getByText("$1,050.00 MXN")).toBeTruthy();
    expect(screen.getByText("$1,200.00 MXN")).toBeTruthy(); // Girly 3 × $400, tachado
    expect(screen.queryByRole("button", { name: /Ayuda sobre/ })).toBeNull();
  });

  it("aria-expanded alterna y la ayuda cerrada al alcanzar la tarifa no reaparece sola", async () => {
    const prices = { t_retail: 105, t_girly: 70, t_iconic: 45 };
    mocks.loadPublicCatalog.mockResolvedValue({
      store,
      catalog: { ...catalog, products: [{ ...catalog.products[0], prices }] },
    });
    localStorage.setItem(cartKey, JSON.stringify({
      v: 1,
      lines: [{ productSlug: "anillo-blossom", name: "Anillo Blossom", sku: "AAN1385", qty: 1 }],
    }));
    await renderStore();
    await openDrawer();
    const help = screen.getByRole("button", { name: "Ayuda sobre Girly" });
    expect(help.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(help);
    expect(help.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText(/Agrega 4 piezas más para desbloquear este precio/)).toBeTruthy();
    // Alcanza Girly (5): el «?» desaparece y la ayuda queda CERRADA de verdad.
    const row = within(screen.getByRole("list")).getByText("Anillo Blossom").closest("li")!;
    for (let i = 0; i < 4; i++) {
      fireEvent.click(within(row).getByRole("button", { name: "Sumar una pieza de Anillo Blossom" }));
    }
    await waitFor(() => expect(screen.queryByRole("button", { name: "Ayuda sobre Girly" })).toBeNull());
    expect(screen.queryByText(/Agrega \d piezas más/)).toBeNull();
    // Baja del mínimo (5 → 3): el «?» vuelve, pero el texto NO se reabre solo.
    fireEvent.click(within(row).getByRole("button", { name: "Restar una pieza de Anillo Blossom" }));
    fireEvent.click(within(row).getByRole("button", { name: "Restar una pieza de Anillo Blossom" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Ayuda sobre Girly" })).toBeTruthy());
    expect(screen.getByRole("button", { name: "Ayuda sobre Girly" }).getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText(/Agrega \d piezas más/)).toBeNull();
  });
});

describe("#489 legacy sold_out cannot override inventory", () => {
  it("shows the stocked piece in the hidden-sold-out grid and offers a normal purchase in its detail", async () => {
    const stocked = { ...catalog.products[0], availability: "sold_out", stockSignal: "disponible" as const };
    mocks.loadPublicCatalog.mockResolvedValue({ store: { ...store, storefront: { showSoldOut: false } }, catalog: { ...catalog, products: [stocked] } });
    const view = await renderStore();
    expect(screen.getByRole("article", { name: stocked.name })).toBeTruthy();
    mocks.loadPublicProduct.mockResolvedValue({ store, product: { ...detail, ...stocked, images: [], categories: [] } });
    view.rerender(<OliviaStorefront route={productRoute} />);
    await screen.findByRole("heading", { name: stocked.name, level: 1 });
    expect(screen.queryByText("Agotado")).toBeNull();
    expect(screen.getByRole("link", { name: /Comprar por WhatsApp/ })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Agregar al carrito" }));
    expect(screen.getByRole("group", { name: `Cantidad de ${stocked.name}` })).toHaveTextContent("1");
  });
});

it("#489 preserves the chosen color in quantity, saved cart and WhatsApp", async () => {
  const design = { ...detail, stockSignal: "disponible" as const, availability: "sold_out", canInquire: true, variants: [
    { id: "silver", color: "Plateado", imageUrl: null, stockSignal: "disponible" as const },
    { id: "gold", color: "Dorado", imageUrl: null, stockSignal: "agotado" as const },
  ] };
  localStorage.setItem(cartKey, JSON.stringify({ v: 1, lines: [{ productSlug: `${detail.productSlug}~silver`, name: `${detail.name} · Plateado`, sku: detail.sku, qty: 2, inquire: true }] }));
  mocks.loadPublicCatalog.mockResolvedValue({ store, catalog: { ...catalog, products: [design] } });
  mocks.loadPublicProduct.mockResolvedValue({ store, product: design });
  render(<OliviaStorefront route={productRoute} />);
  await screen.findByRole("heading", { name: detail.name, level: 1 });
  expect(screen.getByRole("combobox", { name: "Color" })).toBeTruthy();
  expect(screen.getByRole("group", { name: `Cantidad de ${detail.name} · Plateado` })).toHaveTextContent("2");
  expect(decodeURIComponent(screen.getByRole("link", { name: /Comprar por WhatsApp/ }).getAttribute("href")!)).toContain("Plateado");
  fireEvent.change(screen.getByRole("combobox", { name: "Color" }), { target: { value: "gold" } });
  expect(screen.getByText("Agotado")).toBeTruthy();
  expect(screen.getByRole("link", { name: /Preguntar por esta pieza/ })).toBeTruthy();
});

describe("#461 detalle — selección exacta color × talla (Dorado 4–7, Plateado 8–10)", () => {
  const sizedDetail: PublicProductDetail = {
    ...detail,
    variants: [
      { id: "v_dorado", color: "Dorado", imageUrl: null, stockSignal: "disponible", prices: { t_retail: 150, t_girly: 130, t_iconic: 100 }, sizes: [
        { id: "d4", size: "4", stockSignal: "disponible" },
        { id: "d5", size: "5", stockSignal: "disponible" },
        { id: "d6", size: "6", stockSignal: "disponible" },
        { id: "d7", size: "7", stockSignal: "disponible" },
      ] },
      { id: "v_plateado", color: "Plateado", imageUrl: null, stockSignal: "disponible", prices: { t_retail: 190, t_girly: 170, t_iconic: 140 }, sizes: [
        { id: "p8", size: "8", stockSignal: "disponible" },
        { id: "p9", size: "9", stockSignal: "disponible" },
        { id: "p10", size: "10", stockSignal: "disponible" },
      ] },
    ],
  };

  async function openDetail(product: PublicProductDetail = sizedDetail) {
    mocks.loadPublicProduct.mockResolvedValue({ product, store });
    const view = render(<OliviaStorefront route={productRoute} />);
    await screen.findByRole("heading", { name: product.name });
    return view;
  }

  it("el color ofrece sólo SUS tallas y la línea agregada es la combinación exacta", async () => {
    await openDetail();
    const talla = screen.getByRole("combobox", { name: "Talla" });
    const options = within(talla as HTMLElement).getAllByRole("option").map((o) => o.textContent);
    expect(options).toEqual(["4", "5", "6", "7"]); // Dorado por defecto; 8–10 no existen aquí
    fireEvent.change(talla, { target: { value: "d6" } });
    fireEvent.click(screen.getByRole("button", { name: "Agregar al carrito" }));
    const saved = JSON.parse(localStorage.getItem(cartKey)!);
    expect(saved.lines[0]).toMatchObject({
      productSlug: "anillo-blossom~v_dorado~d6",
      name: "Anillo Blossom · Dorado · 6",
      unitPrices: { t_retail: 150, t_girly: 130, t_iconic: 100 },
    });
  });

  it("muestra el precio del color elegido y conserva esos niveles en la bolsa", async () => {
    await openDetail();
    const prices = screen.getByRole("region", { name: "Precios por pieza" });
    expect(within(prices).getByText("$150")).toBeTruthy();
    fireEvent.change(screen.getByRole("combobox", { name: "Color" }), { target: { value: "v_plateado" } });
    expect(within(prices).getByText("$190")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Agregar al carrito" }));
    const saved = JSON.parse(localStorage.getItem(cartKey)!);
    expect(saved.lines[0]).toMatchObject({
      productSlug: "anillo-blossom~v_plateado~p8",
      unitPrices: { t_retail: 190, t_girly: 170, t_iconic: 140 },
    });
  });

  it("cambiar de color conserva la talla sólo si sigue siendo válida y re-verifica su disponibilidad", async () => {
    await openDetail();
    fireEvent.change(screen.getByRole("combobox", { name: "Talla" }), { target: { value: "d6" } });
    fireEvent.change(screen.getByRole("combobox", { name: "Color" }), { target: { value: "v_plateado" } });
    // 6 no existe en Plateado → cae a su primera talla (8), nunca a una inventada
    expect((screen.getByRole("combobox", { name: "Talla" }) as HTMLSelectElement).value).toBe("p8");
    // Dorado de nuevo: la etiqueta 6 se recuerda y reaparece
    fireEvent.change(screen.getByRole("combobox", { name: "Color" }), { target: { value: "v_dorado" } });
    expect((screen.getByRole("combobox", { name: "Talla" }) as HTMLSelectElement).value).toBe("d6");
  });

  it("talla agotada marca Agotado y la compra pasa a preguntar", async () => {
    const agotada: PublicProductDetail = {
      ...sizedDetail,
      canInquire: true, // #135: la pieza sigue solicitable por encargo
      variants: sizedDetail.variants!.map((v) => v.id === "v_dorado" ? { ...v, sizes: v.sizes!.map((s) => s.id === "d6" ? { ...s, stockSignal: "agotado" as const } : s) } : v),
    };
    await openDetail(agotada);
    fireEvent.change(screen.getByRole("combobox", { name: "Talla" }), { target: { value: "d6" } });
    expect(screen.getByText("Agotado")).toBeTruthy();
    expect(screen.getByText(/Preguntar por esta pieza/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Agregar al carrito" }));
    const saved = JSON.parse(localStorage.getItem(cartKey)!);
    expect(saved.lines[0]).toMatchObject({ productSlug: "anillo-blossom~v_dorado~d6", inquire: true });
  });
});
describe("#219 — contratos de captura del catálogo público (auditoría)", () => {
  async function openNamedDrawer() {
    const view = await renderStore();
    await addFromDetail(view, 0);
    await openDrawer();
    const dialog = screen.getByRole("dialog", { name: "Tu pedido" });
    const field = within(dialog).getByLabelText("Tu nombre") as HTMLInputElement;
    return { field };
  }

  it("«Tu nombre»: el pegado con saltos de línea queda en una sola línea; el mensaje usa el nombre limpio", async () => {
    const { field } = await openNamedDrawer();
    // The single-line input itself drops the pasted newline (DOM value
    // sanitization); our handler turns the tab into a space. Either way the
    // capture can never hold a control character.
    fireEvent.change(field, { target: { value: "Ana\nPaola\tGarcía" } });
    expect(field.value).not.toMatch(/[\r\n\t]/);
    expect(field.value).toContain("Paola García");
    fireEvent.change(field, { target: { value: "Ana Paola García" } });
    const send = screen.getByRole("link", { name: "Enviar solicitud por WhatsApp" }) as HTMLAnchorElement;
    const text = decodeURIComponent(send.href.split("text=")[1]);
    expect(text).toContain("soy Ana Paola García,");
  });

  it("«Tu nombre» declara tope de 60 y la captura nunca lo excede", async () => {
    const { field } = await openNamedDrawer();
    expect(field).toHaveAttribute("maxlength", "60");
    fireEvent.change(field, { target: { value: "x".repeat(80) } });
    expect(field.value).toBe("x".repeat(60));
  });

  it("el nombre con marcas de WhatsApp llega escapado y sin espacios de más (regresión de uso)", async () => {
    const { field } = await openNamedDrawer();
    fireEvent.change(field, { target: { value: "  Ana *Lux*  " } });
    const send = screen.getByRole("link", { name: "Enviar solicitud por WhatsApp" }) as HTMLAnchorElement;
    const text = decodeURIComponent(send.href.split("text=")[1]);
    expect(text).toContain("soy Ana \\*Lux\\*,");
    expect(text).not.toMatch(/soy {2,}/);
  });
});
