import { test as base, expect, type Page } from "@playwright/test";
import { ensureStoreActive, gotoClean, loginAsFirstAdmin } from "./helpers";

// #582 — browser regression for the compact mobile bar: five destinations
// with icon + ONE label line, no horizontal overflow at 320/390, the active
// section recognized inside its pages and on browser-back, ≤2 interactions
// to any destination, and the content reserving the bar's real height (the
// LAST row of a collection stays reachable). Desktop (1280) keeps the
// sidebar — covered by admin-areas.spec.ts.

let sharedPage: Page | null = null;
const test = base.extend<{ sharedPage: Page }>({
  sharedPage: async ({}, use) => {
    if (!sharedPage) throw new Error("sharedPage not initialized in beforeAll");
    await use(sharedPage);
  },
});

test.beforeAll(async ({ browser }) => {
  const ctx = await browser.newContext({ hasTouch: true });
  sharedPage = await ctx.newPage();
  await loginAsFirstAdmin(sharedPage);
});

test.afterAll(async () => {
  await sharedPage?.context().close();
  sharedPage = null;
});

const BAR = 'nav[aria-label="Navegación principal"]';

async function barOverflow(page: Page) {
  return page.evaluate(() => {
    const nav = document.querySelector('nav[aria-label="Navegación principal"]');
    if (!nav) return { navWidth: -1, overflow: -1 };
    const labels = [...nav.querySelectorAll("button > span:last-child")];
    const clipped = labels.filter((label) => label.scrollWidth > label.clientWidth + 1).length;
    return { navWidth: nav.getBoundingClientRect().width, clipped };
  });
}

for (const width of [320, 390]) {
  test(`barra de cinco destinos sin desborde ni etiquetas cortadas a ${width}px`, async ({ sharedPage: page }, testInfo) => {
    test.skip(testInfo.project.name !== "mobile", "barra móvil es chrome del proyecto móvil");
    await page.setViewportSize({ width, height: 844 });
    await gotoClean(page, "/");
    await expect(page.locator(BAR)).toBeVisible();
    for (const name of ["Inicio", "Ventas", "Inventario", "Compras", "Más"]) {
      const accessibleName = name === "Inventario" ? "Inventario y catálogo" : new RegExp(`^${name}$`);
      await expect(page.locator(BAR).getByRole("button", { name: accessibleName })).toBeVisible();
    }
    // Long area labels never reach the bar.
    await expect(page.locator(BAR)).not.toContainText("Inventario y catálogo");
    await expect(page.locator(BAR)).not.toContainText("Compras y abastecimiento");
    // No horizontal scroll: the document never exceeds the viewport.
    const docOverflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(docOverflow).toBeLessThanOrEqual(0);
    // Every label fits its own button on ONE line.
    const { clipped } = await barOverflow(page);
    expect(clipped).toBe(0);
  });
}

test("misión: desde Puntos de venta → inventario, sección activa, volver con el navegador", async ({ sharedPage: page }, testInfo) => {
  test.skip(testInfo.project.name !== "mobile", "barra móvil es chrome del proyecto móvil");
  await page.setViewportSize({ width: 390, height: 844 });
  // First navigation hydrates the active store (direct deep-links race the
  // store bootstrap); settle on Inicio before the mission.
  await gotoClean(page, "/");
  await expect(page.getByRole("heading", { name: "Inicio" })).toBeVisible({ timeout: 20000 });
  // Points of sale need an inventory-tiered store (on-demand stores get the
  // explainer instead of the screen).
  await ensureStoreActive(page, "Olivia");
  await gotoClean(page, "/ventas/puntos");
  await expect(page.getByRole("heading", { name: "Puntos de venta", exact: true })).toBeVisible({ timeout: 20000 });
  // The bar recognizes the active section inside its page.
  await expect(page.locator(BAR).getByRole("button", { name: "Ventas" })).toHaveAttribute("aria-current", "page");

  // Inventario → Productos in ≤2 interactions.
  await page.locator(BAR).getByRole("button", { name: "Inventario y catálogo" }).click();
  await page.locator(BAR).getByRole("menuitem", { name: "Productos" }).click();
  await expect(page.getByRole("heading", { name: "Catálogo" })).toBeVisible({ timeout: 20000 });
  await expect(page.locator(BAR).getByRole("button", { name: "Inventario y catálogo" })).toHaveAttribute("aria-current", "page");

  // Browser-back returns to Puntos and the bar follows (active recognized).
  await page.goBack();
  await expect(page.getByRole("heading", { name: "Puntos de venta", exact: true })).toBeVisible({ timeout: 20000 });
  await expect(page.locator(BAR).getByRole("button", { name: "Ventas" })).toHaveAttribute("aria-current", "page");
});

test("repetir el área activa vuelve arriba por toque o teclado sin salir de la ruta ni perder el formulario", async ({ sharedPage: page }, testInfo) => {
  test.skip(testInfo.project.name !== "mobile", "la barra compacta es navegación móvil");
  await page.setViewportSize({ width: 390, height: 844 });
  await gotoClean(page, "/productos");
  await expect(page.getByRole("heading", { name: "Catálogo", exact: true })).toBeVisible({ timeout: 20000 });

  // Keep the test deterministic even when the fixture catalog is short. The
  // test-only field makes a route remount/data loss observable without writes.
  await page.locator("main").evaluate((main) => {
    const field = document.createElement("input");
    field.dataset.navRegressionField = "true";
    field.value = "borrador de prueba";
    const spacer = document.createElement("div");
    spacer.dataset.navRegressionSpacer = "true";
    spacer.style.height = "1400px";
    main.append(field, spacer);
  });

  const activeArea = page.locator(BAR).getByRole("button", { name: "Inventario y catálogo" });
  const originalPath = await page.evaluate(() => location.pathname);
  for (const width of [320, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await page.evaluate(() => window.scrollTo(0, 620));
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(100);
    await activeArea.tap();
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
    await expect.poll(() => page.evaluate(() => location.pathname)).toBe(originalPath);
    await expect(activeArea).toHaveAttribute("aria-current", "page");
    await expect(page.locator('[data-nav-regression-field="true"]')).toHaveValue("borrador de prueba");
    const productsItem = page.locator(BAR).getByRole("menuitem", { name: "Productos" });
    await expect(productsItem).toBeVisible();
    await expect(productsItem).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(activeArea).toBeFocused();
    await expect(productsItem).toHaveCount(0);

    await page.evaluate(() => window.scrollTo(0, 620));
    await activeArea.focus();
    await page.keyboard.press("Enter");
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
    await expect.poll(() => page.evaluate(() => location.pathname)).toBe(originalPath);
    await expect(page.locator('[data-nav-regression-field="true"]')).toHaveValue("borrador de prueba");
    await expect(productsItem).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(page.locator(BAR).getByRole("menuitem", { name: "Categorías" })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(activeArea).toBeFocused();
  }
});

test("Inicio sigue navegando desde pantallas auxiliares fuera de las secciones", async ({ sharedPage: page }, testInfo) => {
  test.skip(testInfo.project.name !== "mobile", "barra móvil es chrome del proyecto móvil");
  await page.setViewportSize({ width: 390, height: 844 });
  await gotoClean(page, "/productos/simulador-contribucion");
  const home = page.locator(BAR).getByRole("button", { name: "Inicio" });
  await expect(home).not.toHaveAttribute("aria-current", "page");
  await home.tap();
  await expect.poll(() => page.evaluate(() => location.pathname)).toBe("/");
  await expect(home).toHaveAttribute("aria-current", "page");
});

test("Inicio activo en Ajustes de tienda vuelve arriba sin salir ni descartar la captura", async ({ sharedPage: page }, testInfo) => {
  test.skip(testInfo.project.name !== "mobile", "la barra compacta es navegación móvil");
  await page.setViewportSize({ width: 390, height: 844 });
  await gotoClean(page, "/tienda/configuracion");
  const name = page.getByLabel("Nombre", { exact: true });
  await expect(name).toBeVisible({ timeout: 20000 });
  await name.fill("Nombre temporal de prueba");
  await page.locator("main").evaluate((main) => {
    const spacer = document.createElement("div");
    spacer.style.height = "900px";
    main.append(spacer);
  });

  const activeHome = page.locator(BAR).getByRole("button", { name: "Inicio" });
  await expect(activeHome).toHaveAttribute("aria-current", "page");
  const originalPath = await page.evaluate(() => location.pathname);
  await page.evaluate(() => window.scrollTo(0, 420));
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(100);
  await activeHome.click();

  await expect.poll(() => page.evaluate(() => location.pathname)).toBe(originalPath);
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
  await expect(name).toHaveValue("Nombre temporal de prueba");
});

test("Inicio activo cierra la hoja abierta y deja visible la pantalla", async ({ sharedPage: page }, testInfo) => {
  test.skip(testInfo.project.name !== "mobile", "barra móvil es chrome del proyecto móvil");
  await page.setViewportSize({ width: 390, height: 844 });
  await gotoClean(page, "/");
  await page.locator(BAR).getByRole("button", { name: "Ventas" }).tap();
  await expect(page.getByRole("menu", { name: "Opciones de Ventas" })).toBeVisible();

  await page.locator(BAR).getByRole("button", { name: "Inicio" }).tap();

  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Inicio" })).toBeVisible();
});

test("el contenido reserva la altura real de la barra: el último renglón queda tocable", async ({ sharedPage: page }, testInfo) => {
  test.skip(testInfo.project.name !== "mobile", "barra móvil es chrome del proyecto móvil");
  await page.setViewportSize({ width: 320, height: 844 });
  await gotoClean(page, "/pedidos");
  await expect(page.getByRole("heading", { name: "Pedidos" })).toBeVisible({ timeout: 20000 });
  // The shell consumed the published height…
  const reserved = await page.evaluate(() => {
    const main = document.querySelector("main");
    return main ? getComputedStyle(main).paddingBottom : "";
  });
  expect(parseFloat(reserved)).toBeGreaterThan(40);
  // …so after scrolling to the very END, the last order heading sits fully
  // ABOVE the bar (its bottom edge does not go under the nav).
  const lastHeading = page.getByRole("heading", { name: /#/ }).last();
  await lastHeading.scrollIntoViewIfNeeded();
  await page.evaluate(() => document.scrollingElement?.scrollTo(0, document.scrollingElement.scrollHeight));
  await page.waitForTimeout(150);
  const geometry = await page.evaluate(() => {
    const nav = document.querySelector('nav[aria-label="Navegación principal"]')!;
    const headings = [...document.querySelectorAll("main h3")];
    const last = headings[headings.length - 1];
    if (!last) return { navTop: nav.getBoundingClientRect().top, lastBottom: -1 };
    return { navTop: nav.getBoundingClientRect().top, lastBottom: last.getBoundingClientRect().bottom };
  });
  expect(geometry.lastBottom).toBeGreaterThan(0);
  expect(geometry.lastBottom).toBeLessThanOrEqual(geometry.navTop + 1);
});

test("1280px conserva el menú lateral de escritorio", async ({ sharedPage: page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "sidebar es chrome de escritorio");
  await page.setViewportSize({ width: 1280, height: 800 });
  await gotoClean(page, "/");
  await expect(page.locator("aside")).toBeVisible();
  await expect(page.locator(BAR)).toBeHidden();
  await expect(page.locator("aside").getByRole("button", { name: "Inventario y catálogo" })).toBeVisible();
});
