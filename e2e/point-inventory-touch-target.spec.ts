import { test, expect, type Page } from "@playwright/test";
import {
  ADMIN_EMAIL,
  adminToken,
  ensureStoreActive,
  gotoClean,
  signIn,
  signUp,
  writeEmulatorDoc,
  writeEmulatorDocAsOwner,
} from "./helpers";

const STORE_ID = "store_605_touch_target";
const STORE_NAME = "Bodega táctil 605";
const POINT_ID = `${STORE_ID}__vitrina`;
const POINT_NAME = "Vitrina de prueba";
const PRODUCT_ID = "product_605_touch_target";
const ENTRY_ID = "entry_605_touch_target";
const PRODUCT_NAME = "Anillo de cobre martillado";
const PASSWORD = "password123";
const NOW = new Date().toISOString();

test.beforeAll(async ({ browser }) => {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    try {
      await signIn(page, ADMIN_EMAIL, PASSWORD);
    } catch {
      await signUp(page, ADMIN_EMAIL, PASSWORD);
    }
  } finally {
    await context.close();
  }

  const { uid } = await adminToken(ADMIN_EMAIL, PASSWORD);
  const membership = { ownerUid: uid, memberUids: [uid], pendingInvites: [] };
  await writeEmulatorDoc("stores", STORE_ID, {
    id: STORE_ID,
    name: STORE_NAME,
    slug: "bodega-tactil-605",
    type: "inventory_tiered",
    ...membership,
    createdAt: NOW,
    updatedAt: NOW,
  });
  await writeEmulatorDoc("adminStores", STORE_ID, {
    storeId: STORE_ID,
    name: STORE_NAME,
    slug: "bodega-tactil-605",
    type: "inventory_tiered",
    ...membership,
    retainedPrivacyRequestCount: 0,
    createdAt: NOW,
    updatedAt: NOW,
  });
  await writeEmulatorDoc("products", PRODUCT_ID, {
    id: PRODUCT_ID,
    storeId: STORE_ID,
    name: PRODUCT_NAME,
    sku: "A605-ANILLO",
    category: "jewelry",
    isPublic: false,
    status: "published",
    availability: "available",
    cost: 150,
    prices: { t_retail: 420 },
    quantityOnHand: 1,
    createdAt: NOW,
    updatedAt: NOW,
  });
  await writeEmulatorDocAsOwner("points", POINT_ID, {
    id: POINT_ID,
    storeId: STORE_ID,
    name: POINT_NAME,
    active: true,
    priceTierId: "t_retail",
    commissionRate: 0.2,
    createdAt: NOW,
    updatedAt: NOW,
  });
  await writeEmulatorDocAsOwner("pointEntries", ENTRY_ID, {
    id: ENTRY_ID,
    storeId: STORE_ID,
    pointId: POINT_ID,
    productId: PRODUCT_ID,
    productName: PRODUCT_NAME,
    entryDate: "2026-11-30",
    quantity: 1,
    consumedQty: 0,
    markedPriceCents: 42000,
    unitCostCents: 15000,
    createdAt: NOW,
    updatedAt: NOW,
  });
});

async function openInventory(page: Page) {
  await signIn(page, ADMIN_EMAIL, PASSWORD);
  await gotoClean(page, "/ventas/puntos");
  await ensureStoreActive(page, STORE_NAME);
  await page.getByRole("button", { name: new RegExp(POINT_NAME) }).click();
  await expect(page.getByRole("region", { name: "Inventario del punto" })).toBeVisible();
}

test("la fila frecuente ofrece 40 px para toque y conserva la selección por teclado", async ({ browser }) => {
  const mobileContext = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true });
  try {
    const page = await mobileContext.newPage();
    await openInventory(page);
    const checkbox = page.getByRole("checkbox", { name: PRODUCT_NAME });
    await expect(checkbox).toBeVisible();
    const label = checkbox.locator("xpath=..");
    const box = await label.boundingBox();
    expect(box, "etiqueta visible de la fila").not.toBeNull();
    expect(box!.height, "área táctil de la fila a 390 px").toBeGreaterThanOrEqual(40);
    await label.tap({ position: { x: box!.width - 6, y: box!.height - 2 } });
    await expect(checkbox).toBeChecked();
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
    ).toBeLessThanOrEqual(1);
  } finally {
    await mobileContext.close();
  }

  const desktopContext = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    const page = await desktopContext.newPage();
    await openInventory(page);
    const checkbox = page.getByRole("checkbox", { name: `Seleccionar ${PRODUCT_NAME}` });
    await expect(checkbox).toBeVisible();
    await checkbox.focus();
    await checkbox.press("Space");
    await expect(checkbox).toBeChecked();
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
    ).toBeLessThanOrEqual(1);
  } finally {
    await desktopContext.close();
  }
});

test("el control Piezas sigue accesible cuando la barra de selección aparece en móvil", async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true });
  try {
    const page = await context.newPage();
    await openInventory(page);
    const checkbox = page.getByRole("checkbox", { name: PRODUCT_NAME });
    await checkbox.check();
    const pieces = page.locator(`input[aria-label="Piezas de ${PRODUCT_NAME}"]:visible`).first();
    await expect(pieces).toBeVisible();
    await pieces.evaluate((element) => {
      const targetTop = 611;
      const currentTop = element.getBoundingClientRect().top;
      window.scrollBy(0, currentTop - targetTop);
    });
    await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    const box = await pieces.boundingBox();
    expect(box, "control Piezas con barra activa").not.toBeNull();
    const hit = await page.evaluate(({ x, y, selector }) => {
      const target = document.elementFromPoint(x, y);
      const control = [...document.querySelectorAll<HTMLInputElement>(selector)].find((element) => element.getClientRects().length > 0);
      return {
        reachesControl: !!target && !!control && (target === control || control.contains(target)),
        target: target?.outerHTML.slice(0, 180) ?? "none",
      };
    }, { x: box!.x + box!.width / 2, y: box!.y + box!.height / 2, selector: `input[aria-label="Piezas de ${PRODUCT_NAME}"]` });
    expect(hit.reachesControl, `la barra no debe interceptar Piezas; recibió ${hit.target}`).toBe(true);
  } finally {
    await context.close();
  }
});
