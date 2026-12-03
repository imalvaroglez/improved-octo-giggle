import { test as base, expect, type Page } from "@playwright/test";
import { gotoClean, gotoSantiHome, loginAsFirstAdmin } from "./helpers";

let sharedPage: Page | null = null;
const test = base.extend<{ sharedPage: Page }>({
  sharedPage: async ({}, use) => {
    if (!sharedPage) throw new Error("sharedPage not initialized in beforeAll");
    await use(sharedPage);
  },
});

test.beforeAll(async ({ browser }) => {
  const context = await browser.newContext();
  sharedPage = await context.newPage();
  await loginAsFirstAdmin(sharedPage);
});

test.afterAll(async () => {
  await sharedPage?.context().close();
  sharedPage = null;
});

test("#667 abre una tarjeta de pedido con teclado y conserva la acción accesible", async ({ sharedPage: page }) => {
  await gotoSantiHome(page);
  await gotoClean(page, "/pedidos");
  const openOrder = page.getByRole("button", { name: /^Abrir pedido / }).first();
  await openOrder.focus();
  await expect(openOrder).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { name: "Editar pedido", exact: true })).toBeVisible();
});
