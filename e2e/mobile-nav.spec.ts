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
  const ctx = await browser.newContext();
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
      await expect(page.locator(BAR).getByRole("button", { name: new RegExp(`^${name}$`) })).toBeVisible();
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
  await page.locator(BAR).getByRole("button", { name: "Inventario" }).click();
  await page.locator(BAR).getByRole("menuitem", { name: "Productos" }).click();
  await expect(page.getByRole("heading", { name: "Catálogo" })).toBeVisible({ timeout: 20000 });
  await expect(page.locator(BAR).getByRole("button", { name: "Inventario" })).toHaveAttribute("aria-current", "page");

  // Browser-back returns to Puntos and the bar follows (active recognized).
  await page.goBack();
  await expect(page.getByRole("heading", { name: "Puntos de venta", exact: true })).toBeVisible({ timeout: 20000 });
  await expect(page.locator(BAR).getByRole("button", { name: "Ventas" })).toHaveAttribute("aria-current", "page");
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
