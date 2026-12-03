import { test as base, expect, type Page } from "@playwright/test";
import { ADMIN_EMAIL, adminToken, ensureStoreActive, gotoClean, loginAsFirstAdmin, writeEmulatorDoc, writeEmulatorDocAsOwner } from "./helpers";

// #620 — real browser mission over a representative synthetic cut history.
const STORE_ID = "store_620_cuts_ux";
const STORE_NAME = "Tienda cortes QA";
const POINT_ID = `${STORE_ID}__mostrador`;
const POINT_NAME = "Mostrador QA";
const PASSWORD = "password123";
const now = new Date().toISOString();

let sharedPage: Page | null = null;
const test = base.extend<{ sharedPage: Page }>({
  sharedPage: async ({}, use) => {
    if (!sharedPage) throw new Error("sharedPage not initialized");
    await use(sharedPage);
  },
});

test.beforeAll(async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  sharedPage = await context.newPage();
  await loginAsFirstAdmin(sharedPage, PASSWORD);
  const { uid } = await adminToken(ADMIN_EMAIL, PASSWORD);
  await writeEmulatorDoc("stores", STORE_ID, {
    id: STORE_ID, name: STORE_NAME, slug: "tienda-cortes-qa", type: "inventory_tiered",
    memberUids: [uid], ownerUid: uid, createdAt: now, updatedAt: now,
  });
  await writeEmulatorDoc("adminStores", STORE_ID, { ownerUid: uid, memberUids: [uid] });
  await writeEmulatorDocAsOwner("products", "p620_collar", {
    id: "p620_collar", storeId: STORE_ID, name: "Collar de prueba", category: "jewelry", isPublic: false,
    prices: { t_retail: 680 }, cost: 300, variants: [{ id: "v620_cafe", color: "Café", quantityOnHand: 40 }],
    createdAt: now, updatedAt: now,
  });
  await writeEmulatorDocAsOwner("points", POINT_ID, {
    id: POINT_ID, storeId: STORE_ID, name: POINT_NAME, active: true, priceTierId: "t_retail",
    commissionRate: 0.2, createdAt: now, updatedAt: now,
  });
  await writeEmulatorDocAsOwner("pointEntries", "entry620_cafe", {
    id: "entry620_cafe", storeId: STORE_ID, pointId: POINT_ID, productId: "p620_collar", variantId: "v620_cafe",
    productName: "Collar de prueba", variantColor: "Café", entryDate: "2026-10-01", quantity: 100,
    consumedQty: 60, markedPriceCents: 68000, unitCostCents: 30000, createdAt: now, updatedAt: now,
  });
  const cuts = Array.from({ length: 56 }, (_, index) => {
    const day = String((index % 28) + 1).padStart(2, "0");
    return {
      id: `corte620_history_${String(index).padStart(2, "0")}`, storeId: STORE_ID, pointId: POINT_ID,
      kind: "corte", status: "pendiente_de_cobro", effectiveDate: `2026-10-${day}`,
      commissionRate: 0.2, confirmedBy: uid, confirmedAt: `2026-10-${day}T12:00:00.000Z`,
      lines: [{ productId: "p620_collar", variantId: "v620_cafe", markedPriceCents: 68000, soldQty: 1 }],
      writeOffs: [], saleAllocations: [{ lineIndex: 0, allocations: [{ entryId: "entry620_cafe", quantity: 1 }] }],
      writeOffAllocations: [],
      totals: { grossSaleCents: 68000, commissionCents: 13600, netCents: 54400, soldCostCents: 30000, pendingCostUnits: 0, writeOffCostCents: 0, writeOffPendingUnits: 0, resultCents: 24400, remainingUnits: 99 - index },
    };
  });
  const duplicates = ["10:15:00", "11:20:00", "12:25:00", "13:30:00"].map((time, index) => ({
    id: `corte620_duplicate_${index}`, storeId: STORE_ID, pointId: POINT_ID,
    kind: "corte", status: "pendiente_de_cobro", effectiveDate: "2026-11-29", commissionRate: 0.2,
    confirmedBy: uid, confirmedAt: `2026-11-29T${time}.000Z`,
    lines: [{ productId: "p620_collar", variantId: "v620_cafe", markedPriceCents: 68000, soldQty: 1 }],
    writeOffs: [], saleAllocations: [{ lineIndex: 0, allocations: [{ entryId: "entry620_cafe", quantity: 1 }] }],
    writeOffAllocations: [],
    totals: { grossSaleCents: 68000, commissionCents: 13600, netCents: 54400, soldCostCents: 30000, pendingCostUnits: 0, writeOffCostCents: 0, writeOffPendingUnits: 0, resultCents: 24400, remainingUnits: 40 },
  }));
  for (const cut of [...cuts, ...duplicates]) await writeEmulatorDocAsOwner("pointOperations", cut.id, cut);
});

test.afterAll(async () => {
  await sharedPage?.context().close();
  sharedPage = null;
});

test("60 cortes: filas distinguibles, acciones alineadas y diálogo de anulación comprensible", async ({ sharedPage: page }, testInfo) => {
  const viewport = testInfo.project.name === "mobile" ? { width: 390, height: 844 } : { width: 1280, height: 800 };
  await page.setViewportSize(viewport);
  await gotoClean(page, "/ventas/puntos");
  await ensureStoreActive(page, STORE_NAME);
  await page.getByRole("button", { name: new RegExp(POINT_NAME) }).click();
  await page.getByRole("tab", { name: "Cortes" }).click();
  await expect(page.getByText("60 cortes")).toBeVisible();

  const paymentButtons = page.getByRole("button", { name: "Registrar cobro" });
  await expect(paymentButtons).toHaveCount(20);
  const axes = await paymentButtons.evaluateAll((buttons) => buttons.map((button) => button.getBoundingClientRect().x));
  expect(Math.max(...axes) - Math.min(...axes)).toBeLessThanOrEqual(2);

  const search = page.getByLabel("Buscar por fecha, pieza o estado");
  await search.fill("29 nov 2026");
  await expect(page.getByText("4 de 60 cortes")).toBeVisible();
  for (const reference of ["Corte · 04:15:00", "Corte · 05:20:00", "Corte · 06:25:00", "Corte · 07:30:00"]) {
    await expect(page.getByText(reference)).toBeVisible();
  }
  await expect(page.locator("body")).not.toContainText("corte620_duplicate_");

  await page.getByRole("button", { name: "Anular corte" }).last().click();
  const annulDialog = page.getByRole("dialog", { name: "Anular corte" });
  await expect(annulDialog.getByText("Piezas que regresan al almacén")).toBeVisible();
  await expect(annulDialog.getByText(/1 vendida · Café · Collar de prueba/)).toBeVisible();
  await page.getByRole("button", { name: "Cancelar" }).click();

  await page.getByRole("button", { name: "Corregir corte" }).last().click();
  const correctDialog = page.getByRole("dialog", { name: "Corregir corte" });
  const width = await correctDialog.evaluate((dialog) => dialog.getBoundingClientRect().width);
  expect(width).toBeGreaterThan(viewport.width < 600 ? viewport.width - 60 : 600);
  await expect(correctDialog.getByLabel("Vendidas · Collar de prueba Café")).toBeVisible();
  await expect(correctDialog.getByLabel("Motivo de la corrección")).toBeVisible();
  await expect(correctDialog.getByRole("button", { name: "Corregir corte" })).toBeVisible();

  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
});
