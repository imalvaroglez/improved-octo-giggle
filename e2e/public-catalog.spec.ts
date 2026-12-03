import { test, expect, type Page } from "@playwright/test";
import { ADMIN_EMAIL, FIRESTORE_REST as FS, gotoClean, mintUserToken, toFields, seedEmulatorFixtures, signIn, ensureStoreActive } from "./helpers";

// End-to-end for the PUBLIC CLOUD CATALOG (/catalogo/:slug) against the
// Firebase Emulator. An anonymous visitor (no session) reads the public
// projection collections. Verifies: public products render, private products
// and private fields never appear, and unknown slug -> not-found.
//
// The public projection is seeded directly via the Firestore emulator REST API
// (not via an admin signup) so this suite is deterministic and independent of
// whether a super_admin already exists from firebase.spec.ts.
//
// Prereq: emulator running (`npm run emulators`); app served with
// VITE_FIREBASE_EMULATOR=true. globalSetup wipes Auth + Firestore before run.



// Storage-emulator images occasionally fail their FIRST decode with
// EncodingError (CI run 41954047219; the SAME SHA passed on rerun, so the
// failure is nondeterministic and the emulator logs nothing per test). Instead
// of failing blind, capture what the URL actually served and retry once — if
// it still fails, the report carries the evidence needed for a root cause.
async function decodeWithEvidence(locator: import("@playwright/test").Locator) {
  const attempt = () => locator.evaluate(async (image: HTMLImageElement) => { await image.decode(); });
  try {
    await attempt();
  } catch (error) {
    const evidence = await locator.evaluate(async (image: HTMLImageElement) => {
      const src = image.currentSrc || image.src;
      try {
        const response = await fetch(src);
        const bytes = Array.from(new Uint8Array(await response.arrayBuffer()).subarray(0, 16));
        return { src, status: response.status, contentType: response.headers.get("content-type"), firstBytes: bytes };
      } catch (fetchError) {
        return { src, fetchError: String(fetchError) };
      }
    });
    console.error(`[decode-evidence] ${JSON.stringify(evidence)} (decode error: ${String(error)})`);
    await attempt(); // one retry: a transient emulator hiccup must not fail the suite silently
  }
}

// Wipe the public projection collections so the REST seed below is the ONLY
// source of public docs. firebase.spec (which runs before this file in the
// foundation project) seeds via the app and writes publicProducts/publicStores
// too — without this purge the anonymous catalog would show duplicate products
// and the strict-mode assertions below would fail.
async function wipePublicProjection() {
  const seed = await mintUserToken();
  const auth = { Authorization: `Bearer ${seed.token}` };
  // Slug reservations are intentionally not listable. Remove only this spec's
  // known fixtures so a Playwright worker restart can seed them again safely.
  for (const slug of ["santi", "joyeria"]) {
    await fetch(`${FS}/slugs/${slug}`, { method: "DELETE", headers: auth });
  }
  for (const col of ["publicProducts", "publicStores", "publicCatalogs", "slugs"]) {
    try {
      // List via the authenticated REST endpoint (read rules require auth).
      const res = await fetch(`${FS}/${col}`, { headers: auth });
      if (!res.ok) continue;
      const data = (await res.json()) as { documents?: { name: string }[] };
      for (const doc of data.documents ?? []) {
        // doc.name is the full resource path; DELETE via the REST base URL.
        const docPath = doc.name.replace(/^projects\/[^/]+\/databases\/[^/]+\/documents\//, "");
        await fetch(`${FS}/${docPath}`, { method: "DELETE", headers: auth });
      }
    } catch {
      // Collection may not exist yet — nothing to wipe.
    }
  }
}

// Seed a minimal public projection in the 3-doc model: publicStores (identity)
// + publicCatalogs (categories + product summaries, with storeId so the product
// route can resolve). The Santi store deliberately carries membership fields on
// the PUBLIC doc to prove the rules/projection never surface them to an
// anonymous reader — written here only because this REST seed bypasses the
// app's projection logic; the real app never writes them to publicStores.
async function seedPublicProjection() {
  const seed = await mintUserToken();
  const auth = { "Content-Type": "application/json", Authorization: `Bearer ${seed.token}` };

  const stores = [
    { slug: "santi", storeId: "store_santi", name: "Santi", type: "on_demand", whatsappPhone: "5215512345678", storefront: null },
    { slug: "joyeria", storeId: "store_joyeria", name: "Joyería", type: "inventory_tiered", whatsappPhone: null, storefront: null,
      priceTiers: [{ id: "t_retail", label: "Regular", order: 1 }], defaultTierId: "t_retail" },
  ];
  // Product summaries live INSIDE publicCatalogs (the grid source).
  const summary = (productSlug: string, name: string, storeSlug: string, extra: Record<string, unknown> = {}) => ({
    productSlug, name, storeSlug, imageUrl: null, availability: "available",
    storeId: `store_${storeSlug.replace(/-/g, "_")}`, isFeatured: false, isNew: false, canInquire: false, categoryIds: [], sortOrder: 0, ...extra,
  });
  const catalogs = [
    {
      slug: "santi", storeId: "store_santi", storeSlug: "santi",
      categories: [],
      products: [
        summary("perfume-baccarat-rouge-540", "Perfume Baccarat Rouge 540", "santi", { price: 1500 }),
        summary("tenis-jordan-1-retro", "Tenis Jordan 1 Retro", "santi", { price: 3200 }),
      ],
    },
    {
      slug: "joyeria", storeId: "store_joyeria", storeSlug: "joyeria",
      categories: [],
      products: [
        summary("cadena-de-plata-925", "Cadena de plata 925", "joyeria", {
          prices: { t_retail: 1800 },
          variants: [
            { id: "gold", color: "Dorado", imageUrl: null, stockSignal: "disponible", prices: { t_retail: 1800 } },
            { id: "silver", color: "Plateado", imageUrl: null, stockSignal: "disponible", prices: { t_retail: 2200 } },
          ],
        }),
      ],
    },
  ];

  const patch = async (path: string, body: unknown) => {
    const res = await fetch(`${FS}/${path}`, { method: "PATCH", headers: auth, body: JSON.stringify(body) });
    if (!res.ok) throw new Error(`seed write failed for ${path}: ${res.status} ${await res.text()}`);
  };
  await patch(`users/${seed.uid}`, { fields: toFields({ email: ADMIN_EMAIL, emailNormalized: ADMIN_EMAIL.toLowerCase(), emailVerified: true, role: "super_admin" }) });
  for (const store of stores) {
    await patch(`adminStores/${store.storeId}`, {
      fields: toFields({ ...store, ownerUid: seed.uid, memberUids: [seed.uid], pendingInvites: [] }),
    });
    await patch(`stores/${store.storeId}`, { fields: toFields({ ...store, ownerUid: seed.uid, memberUids: [seed.uid] }) });
    await patch(`slugs/${store.slug}`, { fields: toFields({ storeId: store.storeId, ownerUid: seed.uid, claimedAt: Date.now() }) });
  }
  for (const s of stores) await patch(`publicStores/${s.slug}`, { fields: toFields(s) });
  for (const c of catalogs) await patch(`publicCatalogs/${c.slug}`, { fields: toFields(c) });
}


// Seed the STALE-shape regression fixture: a store whose publicStores doc was
// written before storeId existed on that collection. publicStores/olivia has NO
// storeId, while publicCatalogs/olivia and the detail doc carry
// store_olivia — the product detail must still resolve through the catalog
// summary, not the (stale) store identity doc. Doc ids are disjoint from the
// seedPublicProjection fixtures above.
//
// Written with `Authorization: Bearer owner`, the emulator's admin backdoor that
// bypasses security rules: the current rules REQUIRE storeId on publicStores
// creates, so no ordinary authenticated write could produce the stale shape that
// production still carries (that doc predates the rule).
// Synthetic image fixture: never used as a product/brand asset outside tests.
const galleryPhoto = (color: string) => `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="500" height="500"><rect width="500" height="500" fill="#eee5dc"/><circle cx="250" cy="250" r="95" fill="none" stroke="${color}" stroke-width="18"/></svg>`)}`;

async function seedStaleOlivia() {
  const auth = { "Content-Type": "application/json", Authorization: "Bearer owner" };

  const staleStore = {
    slug: "olivia", name: "Olivia", type: "inventory_tiered", whatsappPhone: "5213344836691", storefront: null,
    priceTiers: [
      { id: "t_retail", label: "Regular", order: 0 },
      { id: "t_girly", label: "Girly", order: 1, minPieces: 5 },
      { id: "t_iconic", label: "Iconic", order: 2, minAmount: 1000 },
    ],
    defaultTierId: "t_retail",
  };
  const catalog = {
    slug: "olivia", storeId: "store_olivia", storeSlug: "olivia",
    categories: [{ id: "c_anillos", name: "Anillos", slug: "anillos", sortOrder: 0, imageUrl: null }],
    products: [
      {
        productSlug: "anillo-blossom", name: "Anillo Blossom", storeSlug: "olivia", imageUrl: null, availability: "available",
        storeId: "store_olivia", isFeatured: false, isNew: false, canInquire: false, categoryIds: ["c_anillos"], sortOrder: 0,
        images: [{ url: galleryPhoto("#b99860"), alt: "Anillo de prueba, frente" }, { url: galleryPhoto("#8c795a"), alt: "Anillo de prueba, reverso" }],
        sku: "AAN1385", price: 140, prices: { t_retail: 140, t_girly: 120, t_iconic: 90 }, stockSignal: "disponible",
      },
      {
        productSlug: "aretes-luna", name: "Aretes Luna", storeSlug: "olivia", availability: "available",
        storeId: "store_olivia", isFeatured: false, isNew: false, canInquire: false, categoryIds: [], sortOrder: 0,
        imageUrl: galleryPhoto("#b99860"),
        sku: "OLI-002", price: 120, prices: { t_retail: 120, t_girly: 100, t_iconic: 80 }, stockSignal: "pocas",
      },
    ],
  };
  const detail = {
    storeId: "store_olivia", storeSlug: "olivia", productSlug: "anillo-blossom", name: "Anillo Blossom",
    sku: "OLI-001", publicDescription: null, images: [], material: null, finish: null, dimensions: null, care: null,
    availability: "available", canInquire: false, isFeatured: false, isNew: false, price: 140, prices: catalog.products[0].prices, categories: [],
  };

  const patch = async (path: string, body: unknown) => {
    const res = await fetch(`${FS}/${path}`, { method: "PATCH", headers: auth, body: JSON.stringify(body) });
    if (!res.ok) throw new Error(`seed write failed for ${path}: ${res.status} ${await res.text()}`);
  };
  await patch("publicStores/olivia", { fields: toFields(staleStore) });
  await patch("publicCatalogs/olivia", { fields: toFields(catalog) });
  await patch("publicProducts/store_olivia__anillo-blossom", { fields: toFields(detail) });
  await patch("publicProducts/store_olivia__aretes-luna", { fields: toFields({ ...detail, ...catalog.products[1], images: [{ url: catalog.products[1].imageUrl }] }) });
}

async function openCatalogAnonymous(page: Page, slug: string) {
  await page.context().clearCookies();
  await page.evaluate(() => {
    try { localStorage.clear(); } catch {}
    try { sessionStorage.clear(); } catch {}
    try { indexedDB.deleteDatabase("firebaseLocalStorageDb"); } catch {}
  });
  await gotoClean(page, `/catalogo/${slug}`);
}

async function addOliviaPiece(page: Page, name: string) {
  await page.getByRole("article", { name, exact: true }).getByRole("link", { name: `Ver ${name}`, exact: true }).click();
  await expect(page.getByRole("heading", { name, exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Agregar al carrito", exact: true }).click();
  await page.goBack();
  await expect(page.getByRole("article", { name, exact: true })).toBeVisible();
}

test.beforeAll(async () => {
  await wipePublicProjection();
  await seedPublicProjection();
  await seedStaleOlivia();
});

test("anonymous visitor sees a cloud store's public catalog", async ({ browser }) => {
  const ctx = await browser.newContext();
  const anon = await ctx.newPage();
  await openCatalogAnonymous(anon, "santi");

  await expect(anon.getByRole("heading", { name: "Santi" }).first()).toBeVisible({ timeout: 15000 });
  await expect(anon.getByText("Perfume Baccarat Rouge 540")).toBeVisible();
  await expect(anon.getByText("Tenis Jordan 1 Retro")).toBeVisible();
  await ctx.close();
});

test("generic public catalog accumulates pieces and sends one WhatsApp order", async ({ browser }) => {
  const ctx = await browser.newContext();
  const anon = await ctx.newPage();
  await openCatalogAnonymous(anon, "santi");

  await expect(anon.getByRole("heading", { name: "Santi" }).first()).toBeVisible({ timeout: 15000 });
  const adds = anon.getByRole("button", { name: "Agregar al carrito" });
  await adds.nth(0).click();
  // The first card is now a quantity stepper, so the remaining Add button is the second product.
  await anon.getByRole("button", { name: "Agregar al carrito" }).click();

  const open = anon.getByRole("button", { name: "Abrir pedido" });
  await expect(open).toContainText("2 piezas");
  await open.click();
  await expect(anon.getByRole("heading", { name: "Tu pedido" })).toBeVisible();

  const send = anon.getByRole("link", { name: "Enviar solicitud por WhatsApp" });
  const href = (await send.getAttribute("href")) ?? "";
  expect(href).toContain("wa.me/5215512345678");
  const text = decodeURIComponent(href.split("text=")[1]);
  expect(text).toContain("• 1× Perfume Baccarat Rouge 540");
  expect(text).toContain("• 1× Tenis Jordan 1 Retro");
  await ctx.close();
});

test("public color choice updates its price and keeps that price in the cart", async ({ browser }) => {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const anon = await ctx.newPage();
  await openCatalogAnonymous(anon, "joyeria");
  await expect(anon.getByText("Cadena de plata 925")).toBeVisible();
  await expect(anon.getByText("$1,800")).toBeVisible();
  await anon.getByRole("button", { name: "Plateado" }).click();
  await expect(anon.getByText("$2,200")).toBeVisible();
  await anon.getByRole("button", { name: "Agregar al carrito" }).click();
  const line = await anon.evaluate(() => {
    const saved = JSON.parse(localStorage.getItem("store-os:cart:joyeria") ?? "{}");
    return saved.lines?.[0];
  });
  expect(line).toMatchObject({
    productSlug: "cadena-de-plata-925~silver",
    name: "Cadena de plata 925 · Plateado",
    unitPrices: { t_retail: 2200 },
  });
  await ctx.close();
});

// #359 criterio 4: tras republicar una pieza, una recarga NORMAL (sin limpiar
// caché ni almacenamiento) muestra el cambio y el carrito del visitante se
// conserva. Las lecturas REST van con cache: "no-store" y el SW no controla
// /catalogo/*, así que nada puede retener la proyección anterior.
test("#359 republished piece shows after a normal reload and the cart survives", async ({ browser }) => {
  const ctx = await browser.newContext();
  const anon = await ctx.newPage();
  await openCatalogAnonymous(anon, "santi");
  await expect(anon.getByRole("heading", { name: "Santi" }).first()).toBeVisible({ timeout: 15000 });
  await anon.getByRole("button", { name: "Agregar al carrito" }).first().click();
  await expect(anon.getByRole("button", { name: "Abrir pedido" })).toContainText("1 pieza");

  const seed = await mintUserToken();
  const auth = { "Content-Type": "application/json", Authorization: `Bearer ${seed.token}` };
  const summary = (productSlug: string, name: string, price: number) => ({
    productSlug, name, storeSlug: "santi", imageUrl: null, availability: "available",
    storeId: "store_santi", isFeatured: false, isNew: false, canInquire: false, categoryIds: [], sortOrder: 0, price,
  });
  const writeCatalog = async (products: ReturnType<typeof summary>[]) => {
    const res = await fetch(`${FS}/publicCatalogs/santi`, {
      method: "PATCH", headers: auth,
      body: JSON.stringify({ fields: toFields({ slug: "santi", storeId: "store_santi", storeSlug: "santi", categories: [], products }) }),
    });
    if (!res.ok) throw new Error(`republish failed: ${res.status} ${await res.text()}`);
  };
  try {
    // La operadora republica: la pieza cambia de nombre y precio.
    await writeCatalog([
      summary("perfume-baccarat-rouge-540", "Perfume Baccarat Rouge 540 Edición 2026", 1650),
      summary("tenis-jordan-1-retro", "Tenis Jordan 1 Retro", 3200),
    ]);
    await anon.reload(); // recarga normal
    await expect(anon.getByRole("heading", { name: "Perfume Baccarat Rouge 540 Edición 2026" })).toBeVisible({ timeout: 15000 });
    // El carrito sobrevive: la pieza agregada antes de republicar sigue ahí.
    await expect(anon.getByRole("button", { name: "Abrir pedido" })).toContainText("1 pieza");
  } finally {
    // Restaurar la proyección sembrada para el resto de la suite.
    await writeCatalog([
      summary("perfume-baccarat-rouge-540", "Perfume Baccarat Rouge 540", 1500),
      summary("tenis-jordan-1-retro", "Tenis Jordan 1 Retro", 3200),
    ]);
    await ctx.close();
  }
});

test("anonymous visitor never sees private fields", async ({ browser }) => {
  const ctx = await browser.newContext();
  const anon = await ctx.newPage();
  await openCatalogAnonymous(anon, "joyeria");

  await expect(anon.getByRole("heading", { name: "Joyería" }).first()).toBeVisible({ timeout: 15000 });
  await expect(anon.getByText("Cadena de plata 925")).toBeVisible();

  // Private/cost/profit fields must never render (the projection omits them).
  await expect(anon.getByText(/Ganancia/)).toHaveCount(0);
  await expect(anon.getByText(/Costo/)).toHaveCount(0);
  // WhatsApp contact CTA present (public interaction only).
  await expect(anon.getByRole("link", { name: "Preguntar por WhatsApp" })).toBeVisible();
  await ctx.close();
});

test("unknown slug shows not-found", async ({ browser }) => {
  const ctx = await browser.newContext();
  const anon = await ctx.newPage();
  await openCatalogAnonymous(anon, "no-existe-tal-tienda");
  await expect(anon.getByText("Tienda no encontrada")).toBeVisible({ timeout: 15000 });
  await ctx.close();
});

test("anonymous visitor opens a product detail from a stale publicStores doc", async ({ browser }) => {
  const ctx = await browser.newContext();
  const anon = await ctx.newPage();
  await openCatalogAnonymous(anon, "olivia");

  await expect(anon.getByRole("heading", { name: "Tu nueva pieza favorita está aquí" }).first()).toBeVisible({ timeout: 15000 });
  const card = anon.getByRole("article", { name: "Anillo Blossom", exact: true });
  await expect(card.getByText("Desde $90", { exact: true })).toBeVisible();
  await expect(card.getByRole("button", { name: /precio|Agregar/ })).toHaveCount(0);
  await card.getByRole("link", { name: "Anillo Blossom", exact: true }).click();
  await expect(anon).toHaveURL(/\/catalogo\/olivia\/producto\/anillo-blossom$/);
  await expect(anon.getByRole("heading", { name: "Anillo Blossom" })).toBeVisible({ timeout: 15000 });
  // 1.13.1: la condición de Iconic es texto visible en la ficha — sin «?» ni
  // ayuda flotante que hacer aparecer.
  await expect(anon.getByText("Con beneficio vigente").first()).toBeVisible();
  await expect(anon.getByRole("button", { name: /Cómo se obtiene/ })).toHaveCount(0);
  await expect(anon.getByText("Pieza no encontrada")).toHaveCount(0);
  await ctx.close();
});

for (const width of [390, 1280]) {
  test(`Olivia catalog keeps category, search and bag navigation coherent at ${width}px`, async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width, height: 844 }, hasTouch: width < 640 });
    const page = await context.newPage();
    await openCatalogAnonymous(page, "olivia");

    await expect(page.getByRole("heading", { name: "Compra por categoría" })).toBeVisible({ timeout: 15000 });
    const categoryCard = page.locator('.olv-category-grid a[href="/catalogo/olivia/categoria/anillos"]');
    await expect(categoryCard).toContainText("Anillos");
    const categoryBox = (await categoryCard.boundingBox())!;
    expect(categoryBox.width).toBeGreaterThanOrEqual(40);
    expect(categoryBox.height).toBeGreaterThanOrEqual(40);
    await categoryCard.click();
    await expect(page).toHaveURL(/\/catalogo\/olivia\/categoria\/anillos$/);
    await expect(page.getByRole("heading", { name: "Anillos" })).toBeVisible();

    await page.getByRole("searchbox", { name: "Buscar una pieza" }).fill("anillo blossom");
    await expect(page.getByRole("article")).toHaveCount(1);
    await addOliviaPiece(page, "Anillo Blossom");
    await page.getByRole("button", { name: "Ver mi selección" }).click();
    const bag = page.getByRole("dialog", { name: "Tu pedido" });
    await expect(bag).toBeVisible();
    await expect(bag.getByText("Anillo Blossom")).toBeVisible();
    await page.keyboard.press("Escape");

    await page.getByLabel("Categorías", { exact: true }).getByRole("link", { name: "Todas las piezas" }).click();
    await expect(page).toHaveURL(/\/catalogo\/olivia$/);
    await expect(page.getByRole("button", { name: "Ver mi selección" })).toContainText("1");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await context.close();
  });
}

test("cart: anonymous visitor accumulates pieces and sends ONE WhatsApp order", async ({ browser }) => {
  const ctx = await browser.newContext();
  const anon = await ctx.newPage();
  await openCatalogAnonymous(anon, "olivia");

  await expect(anon.getByRole("heading", { name: "Tu nueva pieza favorita está aquí" }).first()).toBeVisible({ timeout: 15000 });

  // The minimal grid opens each detail before adding to the selection.
  await addOliviaPiece(anon, "Anillo Blossom");
  await addOliviaPiece(anon, "Aretes Luna");

  // Floating button shows the piece count and opens the drawer.
  const open = anon.getByRole("button", { name: "Abrir pedido" });
  await expect(open).toContainText("2");
  await open.click();

  const dialog = anon.getByRole("dialog", { name: "Tu pedido" });
  await expect(dialog.getByRole("heading", { name: "Tu pedido" })).toBeVisible();
  // Coarse stock legend — never an exact count.
  await expect(dialog.getByText(/Quedan pocas/)).toBeVisible();

  // ONE wa.me message with both lines, calculated price and catalog link.
  const send = anon.getByRole("link", { name: "Enviar solicitud por WhatsApp" });
  const href = (await send.getAttribute("href")) ?? "";
  expect(href).toContain("wa.me/5213344836691");
  const text = decodeURIComponent(href.split("text=")[1]);
  expect(text).toContain("• 1× Anillo Blossom");
  expect(text).toContain("• 1× Aretes Luna");
  expect(text).not.toContain("AAN1385");
  expect(text).not.toContain("OLI-002");
  expect(text).toContain("*2 piezas en total*");
  expect(text).toContain("Subtotal estimado - precio Regular: $260.00 MXN");
  expect(text).toContain("¿Eres Iconic? Subtotal estimado: $170.00 MXN");
  expect(text).not.toContain("Precio aplicable");
  expect(text).toContain("/catalogo/olivia");

  // The cart survives a full reload (localStorage per store slug).
  await anon.reload();
  await expect(anon.getByRole("button", { name: "Abrir pedido" })).toContainText("2", { timeout: 15000 });
  await ctx.close();
});

for (const width of [390, 1280]) {
  test(`Olivia editorial browsing and keyboard order at ${width}px`, async ({ browser }, testInfo) => {
    const context = await browser.newContext({ viewport: { width, height: 900 }, hasTouch: true });
    const page = await context.newPage();
    await openCatalogAnonymous(page, "olivia");
    await expect(page.getByRole("heading", { name: "Tu nueva pieza favorita está aquí" })).toBeVisible();
    await page.getByRole("link", { name: "Explorar piezas" }).click();
    await expect(page.getByRole("searchbox")).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    expect(await page.locator(".olv-grid").evaluate((el) => getComputedStyle(el).gridTemplateColumns.split(" ").length)).toBe(width < 768 ? 2 : 3);
    const card = page.getByRole("article", { name: "Anillo Blossom" });
    await expect(card.getByRole("img")).toHaveAccessibleName("Anillo de prueba, frente");
    await card.getByRole("button", { name: "Foto siguiente de Anillo Blossom" }).click();
    await expect(card.getByRole("img")).toHaveAccessibleName("Anillo de prueba, reverso");
    await card.locator(".olv-photo").evaluate((target) => {
      target.dispatchEvent(new TouchEvent("touchstart", { bubbles: true, touches: [new Touch({ identifier: 0, target, clientX: 180, clientY: 100 })] }));
      target.dispatchEvent(new TouchEvent("touchend", { bubbles: true, changedTouches: [new Touch({ identifier: 0, target, clientX: 70, clientY: 103 })] }));
    });
    await expect(card.getByRole("img")).toHaveAccessibleName("Anillo de prueba, frente");
    await expect(page).toHaveURL(/\/catalogo\/olivia#piezas$/);
    await expect(page.getByRole("button", { name: "Ver mi selección" })).toContainText("0");
    await page.getByRole("searchbox").fill("aan1385");
    await expect(page.getByRole("article")).toHaveCount(1);
    await page.getByRole("searchbox").fill("");
    await page.getByRole("combobox", { name: "Ordenar por" }).selectOption("price-asc");
    await expect(page.getByRole("article").first()).toHaveAccessibleName("Aretes Luna");
    await addOliviaPiece(page, "Aretes Luna");
    await page.getByRole("button", { name: "Ver mi selección" }).click();
    const dialog = page.getByRole("dialog", { name: "Tu pedido" });
    await expect(dialog).toBeVisible();
    await page.keyboard.press("Tab");
    expect(await dialog.evaluate((el) => el.contains(document.activeElement))).toBe(true);
    await page.keyboard.press("Shift+Tab");
    expect(await dialog.evaluate((el) => el.contains(document.activeElement))).toBe(true);
    await page.keyboard.press("Escape");
    await expect(dialog).not.toBeVisible();
    await expect(page.getByRole("button", { name: "Ver mi selección" })).toBeFocused();
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.screenshot({ path: testInfo.outputPath(`olivia-${width}.png`), fullPage: true });
    await context.close();
  });
}


test("owner uploads brand images, publishes, and removes only the replaced logo", async ({ browser }, testInfo) => {
  await seedEmulatorFixtures();
  // The legacy fixture above deliberately lacks storeId and cannot be updated
  // under current rules. This owner test starts with an unpublished storefront.
  await fetch(`${FS}/publicStores/olivia`, { method: "DELETE", headers: { Authorization: "Bearer owner" } });
  const context = await browser.newContext();
  const page = await context.newPage();
  await signIn(page, ADMIN_EMAIL, "password123");
  await ensureStoreActive(page, "Olivia");
  await page.getByRole("button", { name: "Tienda", exact: true }).click();
  await page.getByRole("button", { name: "Editar sitio público" }).click();
  const editor = page.getByRole("dialog", { name: "Sitio público", exact: true });
  const images = await page.evaluate(() => [
    { width: 1000, height: 250, text: "Olivia", fill: null },
    { width: 1280, height: 1600, text: "Portada de prueba", fill: "#eeded6" },
    { width: 600, height: 750, text: "Portada de celular", fill: "#eeded6" },
  ].map(({ width, height, text, fill }) => {
    const canvas = document.createElement("canvas");
    canvas.width = width; canvas.height = height;
    const ctx = canvas.getContext("2d")!;
    if (fill) { ctx.fillStyle = fill; ctx.fillRect(0, 0, width, height); }
    ctx.fillStyle = "#332923"; ctx.font = "60px Georgia";
    ctx.fillText(text, 40, 120);
    return canvas.toDataURL("image/png").split(",")[1];
  }));
  for (let i = 0; i < images.length; i++) {
    await editor.locator('input[type="file"]').nth(i).setInputFiles({ name: `brand-${i}.png`, mimeType: "image/png", buffer: Buffer.from(images[i], "base64") });
    await expect(editor.getByRole("button", { name: "Guardar sitio público" })).toBeEnabled();
  }
  await editor.getByLabel("Descripción de la portada").fill("Colección de prueba");
  await editor.getByLabel("Título principal").fill("Tu nueva pieza favorita está aquí");
  await editor.getByLabel("Mensaje principal").fill("");
  await decodeWithEvidence(editor.getByRole("img", { name: "Vista previa: Portada de celular" }));
  await editor.evaluate((el) => { el.scrollTop = 0; });
  await page.screenshot({ path: testInfo.outputPath("olivia-editor.png") });
  await editor.getByRole("button", { name: "Guardar sitio público" }).click();
  await expect(editor).not.toBeVisible({ timeout: 15000 });
  const anon = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const catalog = await anon.newPage();
  await catalog.goto("/catalogo/olivia");
  const logo = catalog.getByRole("img", { name: "Logo de Olivia", exact: true });
  await expect(logo).toBeVisible();
  const oldLogo = (await logo.getAttribute("src"))!;
  await expect(catalog.getByRole("img", { name: "Colección de prueba" })).toBeVisible();
  for (const width of [390, 1280]) {
    await catalog.setViewportSize({ width, height: 844 });
    await expect(catalog.locator(".olv-intro")).toHaveCount(0);
    const banner = catalog.getByRole("img", { name: "Colección de prueba" });
    await decodeWithEvidence(banner);
    const bannerBox = (await banner.boundingBox())!;
    const headingBox = (await catalog.getByRole("heading", { name: "Tu nueva pieza favorita está aquí" }).boundingBox())!;
    expect(bannerBox.y + bannerBox.height).toBeLessThan(headingBox.y);
    await expect(catalog.getByRole("link", { name: "Explorar piezas" })).toBeVisible();
    await catalog.screenshot({ path: testInfo.outputPath(`olivia-banner-${width}.png`), fullPage: true });
  }
  await decodeWithEvidence(logo);
  const dimensions = await logo.evaluate((image: HTMLImageElement) =>
    ({ width: image.naturalWidth, height: image.naturalHeight })
  );
  expect(dimensions).toEqual({ width: 600, height: 150 });
  expect((await catalog.request.get(oldLogo)).headers()["content-type"]).toContain("image/png");
  await page.getByRole("button", { name: "Editar sitio público" }).click();
  await editor.getByRole("button", { name: "Quitar logo" }).click();
  await editor.getByRole("button", { name: "Guardar sitio público" }).click();
  await expect(editor).not.toBeVisible({ timeout: 15000 });
  await catalog.reload();
  await expect(catalog.getByRole("heading", { name: "Tu nueva pieza favorita está aquí" })).toBeVisible();
  const defaultLogo = catalog.getByRole("img", { name: "Logo de Olivia", exact: true });
  // #365/#359: the default logo is served versioned (?v=<build sha>) — the
  // old `$`-anchored regex failed deterministically once the version landed.
  await expect(defaultLogo).toHaveAttribute("src", /^\/images\/olivia-logo\.png\?v=/);
  await expect(catalog.getByRole("img", { name: "Colección de prueba" })).toBeVisible();
  expect((await catalog.request.get(oldLogo)).status()).toBe(404);
  await anon.close(); await context.close();
});
