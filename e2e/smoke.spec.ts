import { test as base, expect, type Page } from "@playwright/test";
import { loginAsFirstAdmin, gotoSantiHome, switchToStore, openCatalog, gotoClean, writeEmulatorDoc, writeEmulatorDocAsOwner } from "./helpers";

// Real end-to-end smoke against the Firebase Emulator. Firebase Auth persists to
// indexedDB, which Playwright's storageState does NOT capture — so the session
// can't be shared across separate contexts via storageState. Instead, each spec
// file creates ONE browser context in beforeAll, logs in once (wipe + signUp +
// seed), and reuses that same context's page for every test (indexedDB stays
// alive). This keeps the total seed invocations low (seedCloudIfEmpty flakes
// under repeated wipe+seed cycles).

let sharedPage: Page | null = null;
const test = base.extend<{ sharedPage: Page }>({
  sharedPage: async ({}, use) => {
    if (!sharedPage) throw new Error("sharedPage not initialized in beforeAll");
    await use(sharedPage);
  },
});

test.beforeAll(async ({ browser }) => {
  const ctx = await browser.newContext();
  sharedPage = await ctx.newPage();
  await loginAsFirstAdmin(sharedPage);
});

test.afterAll(async () => {
  await sharedPage?.context().close();
  sharedPage = null;
});

test("store owner edits Olivia's storefront in place and the public projection survives reload", async ({ sharedPage: page }) => {
  const body = `Mensaje WYSIWYG ${Date.now()}`;
  await gotoClean(page, "/catalogo/olivia/editar");
  await page.getByRole("button", { name: "Editar sitio" }).click();
  // #386 family: the editor renders asynchronously after "Editar sitio"; under
  // emulator load the default 10s click budget is not always enough.
  const mainMessage = page.getByRole("button", { name: "Editar Mensaje principal" });
  await expect(mainMessage).toBeVisible({ timeout: 25000 });
  await mainMessage.click();
  await page.getByLabel("Mensaje principal").fill(body);
  await page.getByRole("button", { name: "Listo" }).click();
  await page.getByRole("button", { name: /^Guardar$/ }).click();
  await expect(page.getByRole("status").filter({ hasText: "Sitio público actualizado" })).toBeVisible();
  await expect(page.getByText(body)).toBeVisible();

  await page.reload();
  await expect(page.getByText(body)).toBeVisible();

  await gotoClean(page, "/catalogo/olivia");
  await expect(page.getByRole("button", { name: "Editar sitio" })).toHaveCount(0);
});

test("home renders seeded store with primary action", async ({ sharedPage: page }) => {
  await gotoSantiHome(page);
  await expect(page.getByRole("heading", { name: "Inicio", exact: true })).toBeVisible();
  await expect(page.getByText("¿Qué necesitas hacer hoy en Santi?")).toBeVisible();
  await expect(page.getByRole("button", { name: /Nuevo pedido/ })).toBeVisible();
  await expect(page.getByText("Tenis Jordan 1 Retro")).toBeVisible();
});

test("store isolation: Santi product never appears on Joyería catalog", async ({ sharedPage: page }) => {
  await gotoSantiHome(page);
  await openCatalog(page);
  // Switch Santi -> Joyería via the in-app switcher.
  await page.locator("header button, aside button").filter({ hasText: "▾" }).filter({ visible: true }).first().click();
  await page.getByText("Joyería", { exact: true }).first().click();
  await page.waitForTimeout(500);
  await expect(page.getByText("Cadena de plata 925").first()).toBeVisible({ timeout: 10000 });
  await expect(page.getByText("Tenis Jordan 1 Retro")).toHaveCount(0);
});

test("store isolation: an order from another store cannot open by deep link", async ({ sharedPage: page }) => {
  await gotoSantiHome(page);
  await page.goto("/pedidos/order_joyeria_1", { waitUntil: "domcontentloaded" });
  await expect(page.getByText("Pedido no encontrado")).toBeVisible();
  await expect(page.getByText("Cadena de plata 925")).toHaveCount(0);
});

test("create a customer via the sheet form", async ({ sharedPage: page }) => {
  await gotoSantiHome(page);
  const name = `Cliente E2E ${Date.now()}`;
  await gotoClean(page, "/clientes"); // #454: la hoja vive dentro del área Ventas — los flujos navegan por ruta
  await expect(page.getByRole("heading", { name: "Clientes", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "+ Agregar" }).click();
  await expect(page.getByRole("heading", { name: "Agregar cliente" })).toBeVisible();
  await page.getByRole("textbox", { name: "Nombre", exact: true }).fill(name);
  await page.getByLabel("Teléfono").fill("5500000000");
  await page.getByRole("button", { name: "Guardar cliente" }).click();
  await expect(page.getByText(name)).toBeVisible();
});

test("create a product and it appears in the catalog", async ({ sharedPage: page }) => {
  await gotoSantiHome(page);
  const name = `Producto E2E ${Date.now()}`;
  await openCatalog(page);
  await page.getByRole("button", { name: "+ Agregar" }).click();
  await page.getByRole("textbox", { name: "Nombre", exact: true }).fill(name);
  await page.getByLabel("Precio de venta").fill("999");
  // Publish validation requires a primary category. Santi has seeded categories
  // (Perfumes/Tenis/Gorras) after migration; pick one to satisfy it.
  // getByRole, no getByLabel: el label "Categoría" del catálogo envuelve su <select>
  // y su texto incluye los nombres de las categorías — el rol checkbox evita el falso match.
  await page.getByRole("checkbox", { name: /Perfumes|Tenis|Gorras/ }).first().check();
  await page.getByRole("button", { name: "Guardar producto" }).click();
  await expect(page.getByText(name)).toBeVisible();
});

test("create an order and advance its status", async ({ sharedPage: page }) => {
  await gotoSantiHome(page);
  await gotoClean(page, "/pedidos"); // #454: la hoja vive dentro del área Ventas — los flujos navegan por ruta
  await page.getByRole("button", { name: "+ Nuevo" }).click();
  await expect(page.getByRole("heading", { name: "Nuevo pedido" })).toBeVisible();
  await page.getByLabel("Cliente").fill("María López");
  await page.getByLabel("Producto").fill("Perfume Baccarat Rouge 540");
  await page.getByRole("button", { name: "Guardar pedido" }).click();

  // The new order lands at "Preguntó"; the action starts the quoted state.
  const advance = page
    .getByRole("button", { name: /^(Cotizar|Confirmar|Preparar|Marcar listo|Entregar)$/ })
    .first();
  await expect(advance).toBeVisible();
  await advance.click();
  await page.waitForTimeout(200);

  // Persistence: gotoSantiHome reloads + normalizes; return to Pedidos.
  await gotoSantiHome(page);
  await gotoClean(page, "/pedidos"); // #454: la hoja vive dentro del área Ventas — los flujos navegan por ruta
  await expect(page.getByRole("heading", { name: "Pedidos", exact: true })).toBeVisible();
  await expect(page.locator("h3").first()).toBeVisible();
});

test("@functions #568 entrega la última pieza desde Pedidos y la incorpora al primer surtido", async ({ sharedPage: page }) => {
  await gotoSantiHome(page);
  await switchToStore(page, "Olivia");
  const suffix = Date.now();
  const customer = `Surtido ${suffix}`;
  const pointId = `store_olivia__e2e-${suffix}`;
  await writeEmulatorDocAsOwner("points", pointId, {
    id: pointId, storeId: "store_olivia", name: `Punto E2E ${suffix}`, active: true,
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  });

  await gotoClean(page, "/pedidos/nuevo");
  await page.getByRole("button", { name: "+ Nuevo cliente" }).click();
  await page.getByLabel("Nombre", { exact: true }).fill(customer);
  await page.getByLabel("Teléfono").fill("5500000000");
  await page.getByRole("button", { name: "Guardar cliente" }).click();
  await expect(page.getByRole("combobox", { name: "Cliente", exact: true })).toHaveValue(customer);
  await page.getByLabel("Producto").first().fill("Anillo de plata 925");
  await page.getByLabel("Cantidad").first().fill("1");
  await page.getByLabel("Precio unitario").first().fill("800");
  await page.getByRole("button", { name: "Guardar pedido" }).click();
  await expect(page.getByRole("heading", { name: "Pedidos", exact: true })).toBeVisible();

  const heading = page.getByRole("heading", { name: new RegExp(customer) });
  const card = page.locator("div.bg-surface").filter({ has: heading }).first();
  await expect(card).toBeVisible();
  for (const action of ["Cotizar", "Confirmar"]) {
    await card.getByRole("button", { name: action, exact: true }).click();
  }
  await card.getByRole("button", { name: "Preparar", exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Preparar pedido" }).click();
  await expect(card.getByRole("button", { name: "Marcar listo", exact: true })).toBeVisible();
  await card.getByRole("button", { name: "Marcar listo", exact: true }).click();
  await expect(card.getByRole("button", { name: "Entregar", exact: true })).toBeVisible();
  await card.getByRole("button", { name: "Entregar", exact: true }).click();
  const delivery = page.getByRole("dialog", { name: /entrega/i });
  await delivery.getByLabel("Entregar").fill("1");
  await delivery.getByRole("button", { name: "Registrar entrega" }).click();
  await expect(card.getByText("Entregado", { exact: true })).toBeVisible();

  await gotoClean(page, "/ventas/puntos");
  await page.getByText(`Punto E2E ${suffix}`, { exact: true }).click();
  await page.getByRole("button", { name: "Usar como surtido inicial" }).click();
  const candidate = page.getByRole("button", { name: /Listo para surtir/ }).filter({ hasText: customer });
  await expect(candidate).toBeVisible();
  await candidate.click();
  const preview = page.getByRole("dialog", { name: "Vista previa del surtido inicial" });
  await preview.getByRole("checkbox", { name: /quedaron en este punto para venderse después/ }).check();
  await preview.getByRole("button", { name: /Surtir 1 pieza/ }).click();
  await expect(preview).toBeHidden();
  // Verify the durable result in the already-open point inventory. The success
  // toast is transient and can expire while emulator listeners settle.
  await expect(page.locator("p:visible").filter({ hasText: /^Anillo de plata 925$/ }).first()).toBeVisible({ timeout: 15000 });
});

test("order editor uses styled pickers and strict numeric fields", async ({ sharedPage: page }) => {
  await gotoSantiHome(page);
  await page.goto("/pedidos/nuevo", { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(500);

  const customer = page.getByRole("combobox", { name: "Cliente", exact: true });
  await customer.click();
  await expect(page.getByRole("listbox")).toBeVisible();
  await page.getByRole("option", { name: /María López/ }).click();
  await expect(customer).toHaveValue("María López");

  const product = page.getByRole("combobox", { name: "Producto", exact: true }).first();
  await product.click();
  await expect(page.getByRole("listbox")).toBeVisible();
  await page.getByRole("option", { name: /Perfume Baccarat Rouge 540/ }).click();
  await expect(product).toHaveValue("Perfume Baccarat Rouge 540");
  await expect(page.locator("datalist")).toHaveCount(0);

  const quantity = page.getByLabel("Cantidad").first();
  await quantity.fill("2a.5");
  await expect(quantity).toHaveValue("25");
  const price = page.getByLabel("Precio unitario").first();
  await price.fill("175a.2.9");
  await expect(price).toHaveValue("175.29");
  const deposit = page.getByLabel("Anticipo");
  await deposit.fill("1000x.5");
  await expect(deposit).toHaveValue("1000.5");
});

test("inline customer creation keeps the order draft", async ({ sharedPage: page }) => {
  await gotoSantiHome(page);
  await page.goto("/pedidos/nuevo", { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(500);
  await page.getByLabel("Producto").first().fill("Tenis Jordan 1 Retro");
  await page.getByLabel("Cantidad").first().fill("2");
  await page.getByRole("button", { name: "+ Nuevo cliente" }).click();
  await expect(page.getByRole("heading", { name: "Nuevo cliente" })).toBeVisible();
  const name = `Cliente inline ${Date.now()}`;
  await page.getByLabel("Nombre", { exact: true }).fill(name);
  await page.getByRole("button", { name: "Guardar cliente" }).click();
  await expect(page.getByRole("combobox", { name: "Cliente", exact: true })).toHaveValue(name);
  await expect(page.getByLabel("Cantidad").first()).toHaveValue("2");
  await expect(page.getByLabel("Producto").first()).toHaveValue("Tenis Jordan 1 Retro");
  await page.getByRole("button", { name: "Guardar pedido" }).click();
  await expect(page.getByRole("heading", { name: "Pedidos", exact: true })).toBeVisible();
});

test("create a multi-line order with live totals", async ({ sharedPage: page }, testInfo) => {
  await gotoSantiHome(page);
  await page.goto("/pedidos/nuevo", { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(500);
  await page.getByLabel("Cliente").fill("Carlos Ruiz");
  await page.getByLabel("Producto").first().fill("Perfume Baccarat Rouge 540");

  for (let index = 1; index <= 10; index++) {
    await page.getByRole("button", { name: "+ Agregar línea" }).click();
    const productFields = page.getByLabel("Producto");
    await productFields.first().fill(`Producto especial ${index}`);
    await page.getByLabel("Cantidad").first().fill(String(index + 1));
    await page.getByLabel("Precio unitario").first().fill("100");
  }

  // .first(): the fixed action bar (#234) renders a second Total/Saldo on
  // mobile (hidden on desktop) — the summary's value is the first match.
  await expect(page.getByText("$8,700").first()).toBeVisible();
  if (testInfo.project.name === "mobile") {
    const actionBar = page.locator('[aria-label="Acciones del pedido"]');
    const summaryRows = actionBar.locator('[role="group"][aria-label="Resumen del pedido"] p');
    for (const width of [320, 390]) {
      await page.setViewportSize({ width, height: 844 });
      await expect(actionBar).toBeVisible();
      await expect(page.getByRole("group", { name: "Resumen detallado del pedido" })).toBeVisible();
      expect(await page.getByRole("group", { name: "Resumen detallado del pedido" }).evaluate((element) => getComputedStyle(element).position)).toBe("static");
      await expect(summaryRows).toHaveText(["Piezas 66 Total $8,700.00", "Saldo $8,700.00"]);
      for (const row of await summaryRows.all()) {
        await expect(row).toBeVisible();
        expect(await row.evaluate((element) => element.getBoundingClientRect().width)).toBeGreaterThan(0);
      }
      const geometry = await page.evaluate(() => {
        const bar = document.querySelector('[aria-label="Acciones del pedido"]')!.getBoundingClientRect();
        const nav = document.querySelector('nav[aria-label="Navegación principal"]')!.getBoundingClientRect();
        const saveButton = [...document.querySelectorAll('[aria-label="Acciones del pedido"] button')].find((button) => button.textContent?.trim() === "Guardar pedido")!;
        const save = saveButton.getBoundingClientRect();
        return { barBottom: bar.bottom, navTop: nav.top, saveBottom: save.bottom, overflow: document.documentElement.scrollWidth - innerWidth };
      });
      expect(Math.abs(geometry.barBottom - geometry.navTop)).toBeLessThanOrEqual(1);
      expect(geometry.saveBottom).toBeLessThanOrEqual(geometry.navTop);
      expect(geometry.overflow).toBeLessThanOrEqual(0);
    }
    const notes = page.getByLabel("Notas", { exact: true });
    for (const viewport of [{ width: 320, height: 568 }, { width: 320, height: 844 }, { width: 390, height: 844 }]) {
      await page.setViewportSize(viewport);
      await notes.scrollIntoViewIfNeeded();
      await expect(notes).toBeInViewport();
      const geometry = await page.evaluate(() => {
        const notes = document.querySelector("main textarea")!.getBoundingClientRect();
        const bar = document.querySelector('[aria-label="Acciones del pedido"]')!.getBoundingClientRect();
        return { noteTop: notes.top, noteBottom: notes.bottom, barTop: bar.top, noteHeight: notes.height, overflow: document.documentElement.scrollWidth - innerWidth };
      });
      expect(geometry.noteHeight).toBeGreaterThan(0);
      expect(geometry.noteTop).toBeGreaterThanOrEqual(0);
      expect(geometry.noteBottom).toBeLessThanOrEqual(geometry.barTop + 1);
      expect(geometry.overflow).toBeLessThanOrEqual(0);
    }
  } else {
    await expect(page.locator('[aria-label="Acciones del pedido"] [aria-label="Resumen del pedido"]')).toBeHidden();
    expect(await page.getByRole("group", { name: "Resumen detallado del pedido" }).evaluate((element) => getComputedStyle(element).position)).toBe("sticky");
  }
  await page.getByLabel("Anticipo").fill("8700");
  await expect(page.getByText("$0").first()).toBeVisible();
  if (testInfo.project.name === "mobile") {
    await expect(page.locator('[aria-label="Acciones del pedido"] [aria-label="Resumen del pedido"] p').nth(1)).toHaveText("Saldo $0.00");
  }
  await expect(page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).resolves.toBe(true);
  await page.getByRole("button", { name: "Guardar pedido" }).click();
  await expect(page.getByRole("heading", { name: "Pedidos", exact: true })).toBeVisible();
});

test("orders can be searched and filtered by KPI", async ({ sharedPage: page }) => {
  await gotoSantiHome(page);
  await gotoClean(page, "/pedidos"); // #454: la hoja vive dentro del área Ventas — los flujos navegan por ruta
  await expect(page.getByRole("button", { name: /Activos/ })).toBeVisible();
  await expect(page.getByRole("button", { name: /Pendientes/ })).toBeVisible();
  await expect(page.getByRole("button", { name: /Completados/ })).toBeVisible();
  await page.getByRole("button", { name: /Pendientes/ }).click();
  // Seed-backed assertion (order_santi_2: Carlos Ruiz, status "asked" →
  // pending): independent of whether an earlier test created a customer.
  await expect(page.getByRole("heading", { name: /#SANTI2 · Carlos Ruiz/ })).toBeVisible();
  await page.getByLabel("Buscar pedidos").fill("Tenis Jordan");
  await expect(page.getByText(/Tenis Jordan 1 Retro/).first()).toBeVisible();

  const searchBox = await page.getByLabel("Buscar pedidos").boundingBox();
  const firstTitle = await page.locator("h3").first().boundingBox();
  expect(searchBox).toBeTruthy();
  expect(firstTitle).toBeTruthy();
  expect(firstTitle!.y - (searchBox!.y + searchBox!.height)).toBeGreaterThanOrEqual(16);
});

test("data persists across a full reload", async ({ sharedPage: page }) => {
  await gotoSantiHome(page);
  const name = `Persistente E2E ${Date.now()}`;
  await openCatalog(page);
  await page.getByRole("button", { name: "+ Agregar" }).click();
  await page.getByRole("textbox", { name: "Nombre", exact: true }).fill(name);
  await page.getByLabel("Precio de venta").fill("100");
  await page.getByRole("checkbox", { name: /Perfumes|Tenis|Gorras/ }).first().check();
  await page.getByRole("button", { name: "Guardar producto" }).click();
  await expect(page.getByText(name)).toBeVisible();
  // Give the cloud write (saveEntity -> Firestore) a moment to become durable.
  await page.waitForTimeout(1500);
  // gotoSantiHome reloads to "/" + normalizes activeStore to Santi + Inicio.
  await gotoSantiHome(page);
  await openCatalog(page);
  await expect(page.getByText(name)).toBeVisible({ timeout: 15000 });
});

// The "public catalog shows only public products" scenario (originally in the
// unauthenticated local storage path) is covered by public-catalog.spec against the emulator with a
// deterministic REST seed. Removed from smoke because the app-side public
// projection write (seedCloudIfEmpty -> projectPublicForStore) races under the
// emulator and the anonymous visit intermittently hits "Tienda no encontrada".
// public-catalog.spec is the authoritative cover for that surface.

test("mobile viewport: no horizontal scroll, primary button on-screen", async ({ sharedPage: page }, testInfo) => {
  test.skip(testInfo.project.name !== "mobile", "mobile-geometry assertion");
  await gotoSantiHome(page);
  const scrollX = await page.evaluate(() => window.scrollX);
  expect(scrollX).toBe(0);
  const box = await page.getByRole("button", { name: /Nuevo pedido/ }).boundingBox();
  expect(box).toBeTruthy();
  expect(box!.x + box!.width).toBeLessThanOrEqual(392);
});

test("reload restores the selected store and its order draft", async ({ sharedPage: page }) => {
  await gotoSantiHome(page);
  await page.locator("header button, aside button").filter({ hasText: "▾" }).filter({ visible: true }).first().click();
  await page.getByText("Joyería", { exact: true }).first().click();
  await gotoClean(page, "/pedidos"); // #454: la hoja vive dentro del área Ventas — los flujos navegan por ruta
  await page.getByRole("button", { name: "+ Nuevo" }).click();
  await page.getByLabel("Cliente").fill("Ana Torres");
  await page.getByLabel("Producto").first().fill("Cadena de plata 925");
  await page.getByLabel("Cantidad").first().fill("2");
  await expect.poll(() => page.evaluate(() => {
    const key = Object.keys(localStorage).find((item) => item.startsWith("store_os_order_draft_v3::") && item.endsWith("::store_joyeria::new"));
    if (!key) return false;
    return JSON.parse(localStorage.getItem(key) || "{}").lines?.[0]?.quantityText === "2";
  })).toBe(true);
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(page.getByText("Borrador recuperado")).toBeVisible({ timeout: 20000 });
  await expect(page.locator("header button, aside button").filter({ hasText: "Joyería" }).filter({ visible: true }).first()).toBeVisible();
  await expect(page.getByLabel("Producto").first()).toHaveValue("Cadena de plata 925");
  await expect(page.getByLabel("Cantidad").first()).toHaveValue("2");
});

test("customer price level applies to new order lines", async ({ sharedPage: page }) => {
  await gotoSantiHome(page);
  await page.locator("header button, aside button").filter({ hasText: "▾" }).filter({ visible: true }).first().click();
  await page.getByText("Joyería", { exact: true }).first().click();
  await gotoClean(page, "/clientes"); // #454: la hoja vive dentro del área Ventas — los flujos navegan por ruta
  const name = `Precio cliente ${Date.now()}`;
  await page.getByRole("button", { name: "+ Agregar" }).click();
  await page.getByLabel("Nombre", { exact: true }).fill(name);
  await page.getByLabel("Tipo de cliente").selectOption("entrepreneur");
  await page.getByRole("combobox", { name: "Nivel de precio", exact: true }).selectOption("t_wholesale");
  await page.getByRole("button", { name: "Guardar cliente" }).click();
  await expect(page.getByText(name)).toBeVisible();
  await gotoClean(page, "/pedidos"); // #454: la hoja vive dentro del área Ventas — los flujos navegan por ruta
  await page.getByRole("button", { name: "+ Nuevo" }).click();
  // Select the freshly created customer EXPLICITLY from the dropdown instead of
  // relying on the exact-name auto-bind: the customer list arrives via cloud
  // sync, and racing the sync made this test flaky when run after other tests.
  // Clear the restored draft's customer query so the FULL customer list shows
  // (the dropdown filters by the current text), then pick the freshly created
  // customer by partial match — the option's accessible name carries the
  // customer's phone as detail. The auto-waited click also absorbs any delay
  // of the cloud sync delivering the new customer.
  await page.getByLabel("Cliente").fill("");
  await page.getByRole("option", { name: new RegExp(name) }).click();
  // A restored draft of another customer turns this first switch into the
  // confirmation dialog; applying the new customer's prices is the point.
  const switchDialog = page.getByRole("dialog", { name: "Cambiar cliente" });
  if (await switchDialog.isVisible({ timeout: 1500 }).catch(() => false)) {
    await switchDialog.getByRole("button", { name: `Aplicar precios de ${name}` }).click();
  }
  await page.getByLabel("Producto").fill("Cadena de plata 925");
  await expect(page.getByLabel("Precio unitario")).toHaveValue("700");
  await page.getByLabel("Precio unitario").fill("650");
  await page.getByLabel("Cliente").fill("Ana Torres");
  const confirmation = page.getByRole("dialog", { name: "Cambiar cliente" });
  await expect(confirmation).toBeVisible();
  await confirmation.getByRole("button", { name: "Aplicar precios de Ana Torres" }).click();
  await expect(page.getByLabel("Precio unitario")).toHaveValue("650");
  await expect(page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).resolves.toBe(true);
  await page.getByRole("button", { name: "Guardar pedido" }).click();
  await expect(page.getByRole("heading", { name: "Pedidos", exact: true })).toBeVisible();
});

test("review order lines by category and edit a selected line", async ({ sharedPage: page }) => {
  await gotoSantiHome(page);
  await page.goto("/pedidos/nuevo", { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(500);
  await page.getByLabel("Cliente").fill("Carlos Ruiz");
  await page.getByLabel("Producto").first().fill("Perfume Baccarat Rouge 540");
  await page.getByRole("button", { name: "+ Agregar línea" }).click();
  // Prepend (#91): the fresh line lands on TOP, so it is FIRST, not last.
  await page.getByLabel("Producto").first().fill("Encargo especial");
  await page.getByLabel("Precio unitario").first().fill("50");
  await page.getByRole("button", { name: "Revisar por categoría" }).click();
  await expect(page.getByRole("heading", { name: "Perfumes" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Sin categoría" })).toBeVisible();
  await page.getByRole("button", { name: "Editar Encargo especial" }).click();
  await expect(page.getByLabel("Producto").first()).toBeFocused();
  await page.getByRole("button", { name: "Guardar pedido" }).click();
  await expect(page.getByRole("heading", { name: "Pedidos", exact: true })).toBeVisible();
  await page.getByText(/Encargo especial/).first().click();
  await expect(page.getByRole("heading", { name: "Editar pedido", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Revisar por categoría" }).click();
  await expect(page.getByRole("heading", { name: "Perfumes" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Sin categoría" })).toBeVisible();
});
test("copy the saved order detail", async ({ sharedPage: page }) => {
  await gotoSantiHome(page);
  await gotoClean(page, "/pedidos"); // #454: la hoja vive dentro del área Ventas — los flujos navegan por ruta
  await page.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (text: string) => { (window as any).__copiedOrder = text; } } });
  });
  await page.getByRole("button", { name: "Ver detalle para compartir" }).first().click();
  const detail = page.getByRole("dialog", { name: "Detalle para compartir" });
  await expect(detail.getByLabel("Detalle del pedido")).toHaveValue(/\*Detalle de pedido #.*\*/);
  await expect(detail.getByLabel("Detalle del pedido")).toHaveValue(/\*Total\* \$/);
  await expect(page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).resolves.toBe(true);
  await detail.getByRole("button", { name: "Copiar detalle" }).click();
  // #306: sin abonos el Saldo repetiría el Total — el detalle copiado lleva
  // el Total y OMITE el Saldo (los caminos con Saldo visible viven en
  // orderTicket.test.ts: parcial, incidencias, saldo a favor).
  await expect.poll(() => page.evaluate(() => (window as any).__copiedOrder)).toContain("*Total* $");
  await expect.poll(() => page.evaluate(() => (window as any).__copiedOrder)).not.toContain("*Saldo*");
  await expect(page.getByRole("heading", { name: "Pedidos", exact: true })).toBeVisible();
});

test("recorded payments survive reload and an adjustment updates card and history", async ({ sharedPage: page }) => {
  await gotoSantiHome(page);
  await gotoClean(page, "/pedidos"); // #454: hoja dentro del área Ventas — ruta estable
  const card = page.getByRole("heading", { name: /^#SANTI1 ·/ }).locator("../../..");
  await card.getByRole("button", { name: "Cobros", exact: true }).click();
  const sheet = page.getByRole("dialog", { name: /^Cobros del pedido/ });
  await expect(sheet.getByRole("button", { name: "Registrar cobro", exact: true })).toBeEnabled();
  await expect(sheet.getByText("$1,000.00", { exact: true }).first()).toBeVisible();
  // PO 2026-11-03: the pending inherited deposit demands its (estimated)
  // date/method with the first cobro — the block sits above the payment form.
  await sheet.getByRole("combobox", { name: "Método del anticipo", exact: true }).selectOption("cash");
  await sheet.getByLabel("Fecha del anticipo", { exact: true }).fill("2026-10-31");
  await sheet.getByLabel("Monto", { exact: true }).fill("400");
  await sheet.getByRole("button", { name: "Registrar cobro", exact: true }).click();
  await expect(sheet.getByText("$1,400.00", { exact: true })).toBeVisible();
  await expect(sheet.getByText("$800.00", { exact: true })).toBeVisible();
  await sheet.getByRole("button", { name: "Cerrar", exact: true }).click();
  await expect(card.getByText("$1,400.00", { exact: true })).toBeVisible();
  await gotoSantiHome(page);
  await gotoClean(page, "/pedidos"); // #454: hoja dentro del área Ventas — ruta estable
  await expect(card.getByText("$1,400.00", { exact: true })).toBeVisible();
  await card.getByRole("button", { name: "Cobros", exact: true }).click();
  await expect(sheet.getByRole("button", { name: "Registrar ajuste o devolución", exact: true })).toBeEnabled();
  await sheet.getByRole("button", { name: "Registrar ajuste o devolución", exact: true }).click();
  await sheet.getByRole("combobox", { name: /^Dirección/ }).selectOption("subtract");
  await sheet.getByLabel("Monto del ajuste", { exact: true }).fill("150");
  await sheet.getByLabel("Motivo (obligatorio)", { exact: true }).fill("Corrección de prueba");
  await sheet.getByRole("combobox", { name: "Método de devolución" }).selectOption("transfer");
  await sheet.getByLabel("Fecha de devolución", { exact: true }).fill("2026-10-30");
  // #474: money leaving needs the explicit two-tap confirmation.
  await sheet.getByRole("button", { name: "Guardar ajuste", exact: true }).click();
  await sheet.getByRole("button", { name: /Confirmar devolución de \$150\.00/, exact: true }).click();
  await expect(page.getByText("Devolución registrada", { exact: true })).toBeVisible();
  const adjustment = sheet.getByRole("list", { name: "Cobros registrados" }).getByRole("listitem").filter({ hasText: "Corrección de prueba" });
  const expectedDate = await page.evaluate(() => new Date("2026-10-30T00:00:00").toLocaleDateString("es-MX"));
  await expect(adjustment).toContainText(expectedDate);
  await expect(adjustment).toContainText(/Transferencia\s*Devolución/);
  await expect(sheet.getByText("$1,250.00", { exact: true })).toBeVisible();
  await expect(sheet.getByText("$950.00", { exact: true })).toBeVisible();
  await sheet.getByRole("button", { name: "Cerrar", exact: true }).click();
  await expect(card.getByText("$1,250.00", { exact: true })).toBeVisible();
});

test("cancelled orders show money to return separately from five prior debts", async ({ sharedPage: page }) => {
  const now = new Date().toISOString();
  const customerId = "customer_refund_689";
  const cancelledId = "CXL689";
  const order = (id: string, productName: string, total: number, orderStatus: "confirmed" | "cancelled") => ({
    id,
    storeId: "store_santi",
    customerId,
    customerName: "Clienta prueba 689",
    items: [{ lineId: `${id}_L0`, productName, quantity: 1, unitPrice: total, subtotal: total }],
    deposit: 0,
    orderStatus,
    paymentStatus: orderStatus === "cancelled" ? "partial" : "unpaid",
    paymentsReceivedCents: orderStatus === "cancelled" ? 10000 : 0,
    ...(orderStatus === "cancelled" ? { incidents: [{
      id: "incident_refund_689",
      lineId: `${id}_L0`,
      productName,
      quantity: 1,
      reason: "Devolución previa de incidencia sintética",
      originalUnitPriceCents: 2500,
      resolution: { kind: "refund", saleAdjustmentUnitCents: 2500, refundOwedCents: 2500, destination: "refund_pending" },
      events: [{ id: "incident_refund_executed_689", kind: "confirmed", at: "2026-11-01T10:00:00.000Z", by: "synthetic-e2e", detail: { refundExecutedCents: 2500 } }],
    }] } : {}),
    inheritedDepositMaterialized: true,
    createdAt: now,
    updatedAt: now,
  });
  for (let index = 1; index <= 5; index += 1) {
    const id = `PRE6890${index}`;
    await writeEmulatorDocAsOwner("orders", id, order(id, `Pedido anterior 689 ${index}`, 40, "confirmed"));
  }
  await writeEmulatorDocAsOwner("orders", cancelledId, order(cancelledId, "Pedido cancelado 689", 150, "cancelled"));
  await writeEmulatorDocAsOwner(`orders/${cancelledId}/payments`, "receipt_689", {
    id: "receipt_689",
    orderId: cancelledId,
    storeId: "store_santi",
    date: "2026-11-01",
    method: "cash",
    kind: "payment",
    amount: 100,
    createdAt: "2026-11-01T10:00:00.000Z",
    createdBy: "synthetic-e2e",
  });

  await gotoSantiHome(page);
  await gotoClean(page, "/pedidos");
  const card = page.getByRole("heading", { name: /^#CXL689 ·/ }).locator("../../..");
  await card.getByRole("button", { name: "Cobros", exact: true }).click();
  const sheet = page.getByRole("dialog", { name: /^Cobros del pedido/ });
  await expect(sheet.getByRole("heading", { name: "Cobros del pedido #CXL689", exact: true })).toBeVisible();
  await expect(sheet.getByText("Cliente: Clienta prueba 689", { exact: true })).toBeVisible();
  const refund = sheet.getByText("Por devolver", { exact: true });
  await expect(refund).toBeVisible();
  await expect(refund.locator("..")).toContainText("$75.00");
  await expect(sheet.getByText("Total recibido", { exact: true }).locator("..")).toContainText("$100.00");
  await expect(sheet.getByText("Devuelto", { exact: true }).locator("..")).toContainText("$25.00");
  const priorDebts = sheet.getByRole("group", { name: "Adeudos anteriores de la clienta" });
  await expect(priorDebts).toContainText("Por cobrar en total");
  await expect(priorDebts).toContainText("$200.00");
  await expect(priorDebts).not.toContainText("$250.00");

  const list = priorDebts.locator("ul");
  await expect(list.getByRole("listitem")).toHaveCount(5);
  const listBox = await list.boundingBox();
  const fifthRowBox = await list.getByRole("listitem").nth(4).boundingBox();
  expect(listBox && fifthRowBox).toBeTruthy();
  expect(fifthRowBox!.y + fifthRowBox!.height).toBeLessThanOrEqual(listBox!.y + listBox!.height + 1);

  await sheet.getByRole("button", { name: "Registrar ajuste o devolución", exact: true }).click();
  await sheet.getByLabel("Monto del ajuste", { exact: true }).fill("76");
  await sheet.getByLabel("Motivo (obligatorio)", { exact: true }).fill("Intento de devolución superior a lo disponible");
  await sheet.getByRole("combobox", { name: "Método de devolución" }).selectOption("transfer");
  const refundDate = new Date();
  refundDate.setDate(refundDate.getDate() - 1);
  const effectiveDate = refundDate.toISOString().slice(0, 10);
  await sheet.getByLabel("Fecha de devolución", { exact: true }).fill(effectiveDate);
  await sheet.getByRole("button", { name: "Guardar ajuste", exact: true }).click();
  await expect(page.getByText(/El importe supera lo disponible para devolver/i)).toBeVisible();
  await expect(sheet.getByRole("button", { name: /Confirmar devolución/, exact: true })).toHaveCount(0);

  await sheet.getByLabel("Monto del ajuste", { exact: true }).fill("25");
  await sheet.getByLabel("Motivo (obligatorio)", { exact: true }).fill("Devolución de prueba");
  await sheet.getByRole("button", { name: "Guardar ajuste", exact: true }).click();
  await sheet.getByRole("button", { name: /Confirmar devolución de \$25\.00/, exact: true }).click();
  await expect(page.getByText("Devolución registrada", { exact: true })).toBeVisible();
  const adjustment = sheet.getByRole("list", { name: "Cobros registrados" }).getByRole("listitem").filter({ hasText: "Devolución de prueba" });
  const visibleDate = await page.evaluate((isoDate) => new Date(`${isoDate}T00:00:00`).toLocaleDateString("es-MX"), effectiveDate);
  await expect(adjustment).toContainText(visibleDate);
  await expect(adjustment).toContainText(/Transferencia\s*Devolución/);
  await expect(refund.locator("..")).toContainText("$50.00");
  await expect(sheet.getByText("Total recibido", { exact: true }).locator("..")).toContainText("$100.00");
  await expect(sheet.getByText("Devuelto", { exact: true }).locator("..")).toContainText("$50.00");
  await expect(priorDebts).toContainText("$200.00");
  await sheet.getByRole("button", { name: "Cerrar", exact: true }).click();
  await expect(card.getByText("Por devolver", { exact: true })).toBeVisible();
  await expect(card.getByText("$50.00", { exact: true })).toBeVisible();
  await expect(card.getByText("Saldo", { exact: true })).toHaveCount(0);
  await card.getByRole("button", { name: "Cobros", exact: true }).click();

  await page.reload();
  await gotoClean(page, "/pedidos");
  await card.getByRole("button", { name: "Cobros", exact: true }).click();
  await expect(sheet.getByText("Por devolver", { exact: true }).locator("..")).toContainText("$50.00");
  await expect(sheet.getByText("Devuelto", { exact: true }).locator("..")).toContainText("$50.00");

  await sheet.getByRole("button", { name: "Registrar ajuste o devolución", exact: true }).click();
  await sheet.getByLabel("Monto del ajuste", { exact: true }).fill("50");
  await sheet.getByLabel("Motivo (obligatorio)", { exact: true }).fill("Devolución final de prueba");
  await sheet.getByRole("combobox", { name: "Método de devolución" }).selectOption("cash");
  await sheet.getByLabel("Fecha de devolución", { exact: true }).fill(effectiveDate);
  await sheet.getByRole("button", { name: "Guardar ajuste", exact: true }).click();
  await sheet.getByRole("button", { name: /Confirmar devolución de \$50\.00/, exact: true }).click();
  await expect(page.getByText("Devolución registrada", { exact: true })).toBeVisible();
  await expect(sheet.getByText("Total recibido", { exact: true }).locator("..")).toContainText("$100.00");
  await expect(sheet.getByText("Devuelto", { exact: true }).locator("..")).toContainText("$100.00");
  await expect(sheet.getByText("Por devolver", { exact: true }).locator("..")).toContainText("$0.00");
  await expect(priorDebts).toContainText("$200.00");
  await sheet.getByRole("button", { name: "Cerrar", exact: true }).click();
  await expect(card.getByText("Por devolver", { exact: true })).toBeVisible();
  await expect(card.getByText("$0.00", { exact: true })).toBeVisible();
  await expect(card.getByText("Saldo", { exact: true })).toHaveCount(0);
});

test("canonical money in the order editor survives a notes save and reload (#225)", async ({ sharedPage: page }, testInfo) => {
  const id = "order_editor225";
  const productName = "Pieza de prueba del saldo";
  const now = new Date().toISOString();
  await writeEmulatorDoc("orders", id, {
    id, storeId: "store_santi", customerId: "cust_santi_1",
    items: [{ productName, quantity: 1, unitPrice: 720, subtotal: 720 }],
    deposit: 0, orderStatus: "asked", paymentStatus: "unpaid", schemaVersion: 2,
    createdAt: now, updatedAt: now,
  });
  await gotoSantiHome(page);
  await gotoClean(page, "/pedidos"); // #454: hoja dentro del área Ventas — ruta estable
  const card = page.getByRole("heading", { name: /^#TOR225 ·/ }).locator("../../..");
  await card.getByRole("button", { name: "Cobros", exact: true }).click();
  const sheet = page.getByRole("dialog", { name: /^Cobros del pedido/ });
  await sheet.getByLabel("Monto", { exact: true }).fill("590");
  await sheet.getByRole("button", { name: "Registrar cobro", exact: true }).click();
  await expect(sheet.getByText("$590.00", { exact: true }).first()).toBeVisible();
  await expect(sheet.getByText("$130.00", { exact: true })).toBeVisible();
  await sheet.getByRole("button", { name: "Cerrar", exact: true }).click();
  await expect(card.getByText("$130.00", { exact: true })).toBeVisible();

  await card.getByRole("heading").click();
  await expect(page.getByRole("heading", { name: "Editar pedido", exact: true })).toBeVisible();
  const detailedSummary = page.getByRole("group", { name: "Resumen detallado del pedido" });
  const received = detailedSummary.getByText("Recibido", { exact: true }).locator("..");
  const balance = detailedSummary.getByText("Saldo", { exact: true }).locator("..");
  await expect(received).toContainText("$590.00");
  await expect(balance).toContainText("$130.00");
  await expect(page.getByLabel("Anticipo", { exact: true })).toHaveValue("0");
  await page.getByLabel(/Precio unitario/).fill("800");
  await expect(balance).toContainText("$210.00");
  await page.getByLabel("Cantidad", { exact: true }).fill("2");
  await expect(balance).toContainText("$1,010.00");
  await page.getByLabel(/Precio unitario/).fill("720");
  await page.getByLabel("Cantidad", { exact: true }).fill("1");
  await page.getByRole("textbox", { name: "Notas", exact: true }).fill("Nota conservada sin cambiar cobros");
  await expect(balance).toContainText("$130.00");
  await expect(page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).resolves.toBe(true);
  await page.screenshot({ path: testInfo.outputPath("editor-balance.png"), fullPage: true });
  await page.getByRole("button", { name: "Guardar pedido", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Pedidos", exact: true })).toBeVisible();
  await page.reload();
  await expect(card.getByText("$590.00", { exact: true })).toBeVisible();
  await expect(card.getByText("$130.00", { exact: true })).toBeVisible();
  await card.getByRole("button", { name: "Cobros", exact: true }).click();
  await expect(sheet.getByText("$590.00", { exact: true }).first()).toBeVisible();
  await expect(sheet.getByText("$130.00", { exact: true })).toBeVisible();
  await sheet.getByRole("button", { name: "Cerrar", exact: true }).click();
  await card.getByRole("heading").click();
  await expect(page.getByRole("heading", { name: "Editar pedido", exact: true })).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Notas", exact: true })).toHaveValue("Nota conservada sin cambiar cobros");
  await expect(received).toContainText("$590.00");
  await expect(balance).toContainText("$130.00");
});





test("choose the exact color when adding a line to an existing order (#394)", async ({ sharedPage: page }, testInfo) => {
  await page.setViewportSize(testInfo.project.use.viewport ?? { width: 1280, height: 800 });
  const now = new Date().toISOString();
  const baseProduct = {
    storeId: "store_santi", name: "Reloj de prueba", category: "jewelry", price: 300, createdAt: now, updatedAt: now,
  };
  await writeEmulatorDoc("products", "clock_plain", { ...baseProduct, sku: "RELOJ-INDIVIDUAL" });
  await writeEmulatorDoc("products", "clock_colors", {
    ...baseProduct, sku: "RELOJ-COLORES",
    variants: [
      { id: "gold", color: "Dorado", sku: "RELOJ-DORADO", quantityOnHand: 4 },
      { id: "silver", color: "Plateado", sku: "RELOJ-PLATEADO", quantityOnHand: 4 },
    ],
  });
  const orderId = "order_color394";
  await writeEmulatorDoc("orders", orderId, {
    storeId: "store_santi", customerId: "cust_santi_1",
    items: [{ lineId: "existing", productName: "Pieza anterior", quantity: 1, unitPrice: 50, subtotal: 50 }],
    deposit: 0, orderStatus: "confirmed", paymentStatus: "unpaid", schemaVersion: 2, createdAt: now, updatedAt: now,
  });

  await gotoSantiHome(page);
  await gotoClean(page, `/pedidos/${orderId}`);
  await expect(page.getByRole("heading", { name: "Editar pedido", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "+ Agregar línea" }).click();
  const product = page.getByRole("combobox", { name: "Producto", exact: true }).first();
  await product.fill(baseProduct.name);
  await expect(page.getByRole("option", { name: /RELOJ-INDIVIDUAL/ })).toBeVisible();
  const design = page.getByRole("option", { name: /RELOJ-COLORES.*Dorado.*Plateado/ });
  await expect(design).toBeVisible();
  if (testInfo.project.name === "desktop") {
    if (await design.getAttribute("aria-selected") !== "true") await product.press("ArrowDown");
    await expect(design).toHaveAttribute("aria-selected", "true");
    await product.press("Enter");
  } else {
    await design.click();
  }
  const color = page.getByRole("combobox", { name: /^Color\b/ });
  await expect(color).toHaveValue("");
  await color.selectOption("silver");
  await page.getByRole("button", { name: "Revisar por categoría" }).click();
  await expect(page.getByText(/Reloj de prueba · Plateado/)).toBeVisible();
  await expect(page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).resolves.toBe(true);
  await page.getByRole("button", { name: "Guardar pedido", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Pedidos", exact: true })).toBeVisible();

  // #399: the saved color travels with the line — list preview, shared
  // WhatsApp text and receipt keep the exact piece tellable apart from its
  // homonymous ficha after saving.
  const savedCard = page.getByRole("heading", { name: /#LOR394/ }).locator("../../..");
  await expect(savedCard.getByText(/Reloj de prueba · Plateado/)).toBeVisible();
  await savedCard.getByRole("button", { name: "Ver detalle para compartir" }).click();
  await expect(page.getByLabel("Detalle del pedido")).toHaveValue(/Reloj de prueba · Plateado/);
  await expect(page.getByTestId("receipt-preview").getByText(/Reloj de prueba · Plateado/)).toBeVisible();
  await page.getByRole("button", { name: "Cerrar", exact: true }).click();

  await gotoClean(page, `/pedidos/${orderId}`);
  await expect(page.getByRole("combobox", { name: /^Color\b/ })).toHaveValue("silver");
  await expect(page.getByLabel("Producto", { exact: true }).first()).toHaveValue(baseProduct.name);
});
