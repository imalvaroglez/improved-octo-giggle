import { test, expect, type Page } from "@playwright/test";
import {
  ADMIN_EMAIL,
  FIRESTORE_REST,
  PROJECT,
  ensureStoreActive,
  mintUserToken,
  seedEmulatorFixtures,
  signIn,
  toFields,
  wipeEmulator,
} from "./helpers";
import { buildSeedState } from "./seed";
import { buildHomeScaleFixture } from "./home-scale-fixtures";

const VOLUMES = [50, 100, 300] as const;
const STORE_ID = "store_olivia";

type FixtureWrite = { collection: string; id: string; data: Record<string, unknown> | null };

async function commitFixtureWrites(writes: FixtureWrite[]) {
  // This isolated benchmark arranges fixtures, it does not test authorization.
  // The emulator owner credential bypasses rules for one bounded REST commit;
  // the UI action below still runs through the normal authenticated app path.
  for (let start = 0; start < writes.length; start += 400) {
    const batch = writes.slice(start, start + 400).map(({ collection, id, data }) => {
      const name = `projects/${PROJECT}/databases/(default)/documents/${collection}/${id}`;
      return data === null
        ? { delete: name }
        : { update: { name, fields: toFields(data) } };
    });
    const response = await fetch(`${FIRESTORE_REST}:commit`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer owner" },
      body: JSON.stringify({ writes: batch }),
    });
    if (!response.ok) throw new Error(`Falló el lote de fixtures: ${response.status} ${await response.text()}`);
  }
}

async function seedVolume(volume: number) {
  await wipeEmulator();
  await mintUserToken(ADMIN_EMAIL);
  await seedEmulatorFixtures();

  const fixture = buildHomeScaleFixture(volume);
  const priorOliviaOrders = buildSeedState().orders.filter((order) => order.storeId === STORE_ID);
  const writes: FixtureWrite[] = [
    ...priorOliviaOrders.map((order) => ({ collection: "orders", id: order.id, data: null })),
    ...fixture.customers.map((customer) => ({ collection: "customers", id: customer.id, data: customer as unknown as Record<string, unknown> })),
    ...fixture.orders.map((order) => ({ collection: "orders", id: order.id, data: order as unknown as Record<string, unknown> })),
  ];
  await commitFixtureWrites(writes);
  return fixture;
}

function collectErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(`pageerror: ${error.message}`));
  return errors;
}

test.describe.serial("#666 escala de Inicio (50/100/300 pedidos activos)", () => {
  test.setTimeout(180_000);
  test.afterAll(async () => {
    // The dedicated emulator is disposable; still leave it empty before exit.
    await wipeEmulator();
  });

  for (const volume of VOLUMES) {
    test(`Inicio con ${volume} pedidos activos: carga útil, actualización y navegación`, async ({ page }) => {
      const errors = collectErrors(page);
      await seedVolume(volume);
      await signIn(page, ADMIN_EMAIL, "password123");

      // Authentication is complete before timing. This interval includes the
      // real store selection and ends when the operator can act on Inicio; it
      // contains no artificial settle waits or Vite development-server startup.
      const firstUsableStart = performance.now();
      await ensureStoreActive(page, "Olivia");
      const homeHeading = page.getByRole("heading", { name: "Pedidos activos" });
      await expect(homeHeading).toBeVisible({ timeout: 30_000 });
      const activeCount = homeHeading.locator("xpath=..").getByText(String(volume), { exact: true });
      await expect(activeCount).toBeVisible();
      await page.locator("main button", { hasText: /^(Cotizar|Confirmar|Preparar|Marcar listo|Entregar|Cobrar|Abonar)$/ }).first().waitFor({ state: "visible", timeout: 30_000 });
      const firstUsableMs = Math.round(performance.now() - firstUsableStart);

      // Real operator action backed by the Firestore listener/write path.
      const targetCard = page.getByRole("button", { name: /Clienta caso de actualización/ }).locator("xpath=..");
      const quoteAction = targetCard.getByRole("button", { name: "Cotizar", exact: true });
      await expect(quoteAction).toBeVisible();
      const updateStart = performance.now();
      await quoteAction.click();
      await expect(targetCard.getByRole("button", { name: "Confirmar", exact: true })).toBeVisible({ timeout: 15_000 });
      const updateVisibleMs = Math.round(performance.now() - updateStart);

      // Inicio → Pedidos → Inicio, through the real SPA navigation controls.
      const navStart = performance.now();
      await page.getByRole("button", { name: /Ventas ▾/ }).click();
      await page.getByRole("button", { name: "Pedidos", exact: true }).click();
      await expect(page.getByRole("heading", { name: "Pedidos", exact: true })).toBeVisible({ timeout: 30_000 });
      const toOrdersMs = Math.round(performance.now() - navStart);
      const backStart = performance.now();
      await page.goBack();
      await expect(homeHeading).toBeVisible({ timeout: 30_000 });
      const backToHomeMs = Math.round(performance.now() - backStart);

      console.log(`[#666] pedidos activos=${volume} · primera vista utilizable=${firstUsableMs}ms · cambio visible=${updateVisibleMs}ms · Inicio→Pedidos=${toOrdersMs}ms · regreso=${backToHomeMs}ms`);
      expect(errors, `errores de página: ${errors.join(" | ")}`).toHaveLength(0);
    });
  }
});
