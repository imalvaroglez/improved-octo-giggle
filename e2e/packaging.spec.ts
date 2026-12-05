import { test as base, expect, type Page } from "@playwright/test";
import { ADMIN_EMAIL, adminToken, ensureStoreActive, gotoClean, loginAsFirstAdmin, writeEmulatorDoc } from "./helpers";

// #425 — Fer configures a supply-linked material on the long "Emprendedora"
// tier. The draft survives a reload, the selector sees the new material
// immediately, and the mobile hit targets stay usable at 390px.

let sharedPage: Page | null = null;
let storeName = "";
let storeId = "";
let supplyId = "";
const test = base.extend<{ sharedPage: Page }>({
  sharedPage: async ({}, use) => {
    if (!sharedPage) throw new Error("sharedPage not initialized in beforeAll");
    await use(sharedPage);
  },
});

test.beforeAll(async ({ browser }, testInfo) => {
  const ctx = await browser.newContext();
  sharedPage = await ctx.newPage();
  await loginAsFirstAdmin(sharedPage);

  const suffix = testInfo.project.name;
  storeName = `Empaques ${suffix}`;
  storeId = `packaging_${suffix}`;
  supplyId = `packaging_supply_${suffix}`;
  const uid = (await adminToken(ADMIN_EMAIL, "password123")).uid;
  const now = new Date().toISOString();
  await writeEmulatorDoc("stores", storeId, {
    name: storeName,
    slug: storeId,
    type: "inventory_tiered",
    ownerUid: uid,
    memberUids: [uid],
    createdAt: now,
    updatedAt: now,
    priceTiers: [
      { id: "t_regular", label: "Regular", order: 1 },
      { id: "t_iconic", label: "Iconic", order: 2 },
      { id: "t_emprendedora", label: "Emprendedora", order: 3 },
    ],
  });
  await writeEmulatorDoc("adminStores", storeId, { storeId, ownerUid: uid, memberUids: [uid] });
  await writeEmulatorDoc("expenses", supplyId, {
    id: supplyId,
    storeId,
    amount: 341,
    date: "2026-12-04",
    description: "Bolsas para pedidos",
    category: "supplies",
    supply: { quantityInitial: 600, consumptions: [] },
    createdAt: now,
    updatedAt: now,
  });

  await sharedPage.reload();
  await ensureStoreActive(sharedPage, storeName);
});

test.afterAll(async () => {
  await sharedPage?.context().close();
  sharedPage = null;
});

test("el borrador de empaque sobrevive y la fila Emprendedora se opera sin solaparse", async ({ sharedPage: page }, testInfo) => {
  const mobile = testInfo.project.name === "mobile";
  await page.setViewportSize(mobile ? { width: 390, height: 844 } : { width: 1280, height: 800 });
  await gotoClean(page, "/productos/empaques");
  await expect(page.getByRole("heading", { name: "Empaques", exact: true })).toBeVisible();

  await page.getByRole("button", { name: "Usar suministro" }).first().click();
  await page.getByRole("dialog", { name: "Usar suministro" }).getByRole("combobox").selectOption(supplyId);

  const checkbox = page.getByRole("checkbox", { name: "Por pieza · Emprendedora" });
  await expect(checkbox).toBeVisible();
  const geometry = await checkbox.evaluate((input) => {
    const box = input.getBoundingClientRect();
    const label = input.closest("label")!.getBoundingClientRect();
    const tier = input.closest("div.grid")!.querySelector("h3")!.getBoundingClientRect();
    return { inputWidth: box.width, inputHeight: box.height, labelHeight: label.height, checkboxLeft: box.left, tierRight: tier.right };
  });
  expect(geometry.inputWidth).toBeGreaterThanOrEqual(22);
  expect(geometry.inputHeight).toBeGreaterThanOrEqual(22);
  expect(geometry.labelHeight).toBeGreaterThanOrEqual(40);
  expect(geometry.checkboxLeft).toBeGreaterThanOrEqual(geometry.tierRight);

  await checkbox.check();
  await page.getByRole("button", { name: "Agregar a empaques" }).click();
  await expect(page.getByRole("listitem").getByText("Bolsas para pedidos", { exact: true })).toBeVisible();
  const materialSelect = page.getByLabel("Material").first();
  await expect(materialSelect.locator("option", { hasText: "Bolsas para pedidos" })).toHaveCount(1);
  await expect(page.getByText(/Borrador guardado en este dispositivo/)).toBeVisible();

  const documentWidth = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(documentWidth).toBeLessThanOrEqual(0);

  await gotoClean(page, "/productos/empaques");
  await ensureStoreActive(page, storeName);
  await expect(page.getByRole("listitem").getByText("Bolsas para pedidos", { exact: true })).toBeVisible();
  const restoredMaterial = page.getByLabel("Material").first();
  await expect(restoredMaterial.locator("option:checked")).toHaveText("Bolsas para pedidos");
  await expect(page.getByLabel("Unidades").first()).toHaveValue("1");
  await page.getByRole("button", { name: "Guardar empaques" }).click();
  await expect(page.getByText("Empaques guardados.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Sin cambios" })).toBeDisabled();
});
