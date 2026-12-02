import { test, expect, type Page } from "@playwright/test";
import {
  ADMIN_EMAIL,
  ensureStoreActive,
  gotoClean,
  mintUserToken,
  seedEmulatorFixtures,
  signIn,
  wipeEmulator,
  writeEmulatorDoc,
} from "./helpers";

// #666 — Inicio scale investigation: 50 / 100 / 300 ACTIVE synthetic orders
// for ONE store. Instrument: local Firebase emulator (auth+firestore) + vite
// dev server, desktop viewport 1280×800 — timings are RELATIVE indicators of
// client-side rendering cost, not production latency; Firestore read counts
// are DERIVED from the listener structure and declared in the issue report.
// No UI changes here: measurement + functional assertions only.

const VOLUMES = [50, 100, 300] as const;
const STORE_ID = "store_olivia";
const STATUSES = ["asked", "confirmed", "preparing", "ready", "delivered"] as const;

function isoOrder(i: number): string {
  // Spread across the last 30 days so every bucket/date path renders.
  const day = 1 + (i % 28);
  const month = 11;
  return `2026-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}T12:00:00.000Z`;
}

async function seedVolume(totalOrders: number): Promise<void> {
  await wipeEmulator();
  // The wipe emptied Auth: re-create the deterministic admin account before
  // the fixture set (which authenticates as it) and the UI sign-in below.
  await mintUserToken(ADMIN_EMAIL);
  await seedEmulatorFixtures();
  // The fixture set already carries a handful of orders for every store; the
  // volume under study lands on OLIVIA only, mixed statuses/lines/payments.
  const customers = Array.from({ length: 10 }, (_, c) => ({
    id: `c_666_${c}`, storeId: STORE_ID, name: `Clienta ${c}`, createdAt: "2026-10-01T00:00:00.000Z", updatedAt: "2026-10-01T00:00:00.000Z",
  }));
  const orders = Array.from({ length: totalOrders }, (_, i) => {
    const quantity = 1 + (i % 3);
    const unitPrice = 150 + (i % 7) * 25;
    const lines = Array.from({ length: 1 + (i % 4) }, (_, l) => ({
      lineId: `l${l}`, productId: `p_666_${(i + l) % 20}`, productName: `Pieza ${(i + l) % 20}`,
      quantity, unitPrice, subtotal: quantity * unitPrice, cost: 80,
    }));
    return {
      id: `order_666_${i}`, storeId: STORE_ID, customerId: `c_666_${i % 10}`,
      items: lines, deposit: 0, orderStatus: STATUSES[i % STATUSES.length],
      paymentStatus: i % 3 === 0 ? "paid" : i % 3 === 1 ? "partial" : "unpaid",
      createdAt: isoOrder(i), updatedAt: isoOrder(i),
    };
  });
  const writes = [
    ...customers.map((customer) => ["customers", customer.id, customer] as const),
    ...orders.map((order) => ["orders", order.id, order] as const),
  ];
  for (let start = 0; start < writes.length; start += 25) {
    await Promise.all(writes.slice(start, start + 25).map(([collection, id, data]) =>
      writeEmulatorDoc(collection, id, data as unknown as Record<string, unknown>)
    ));
  }
}

function collectErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(`pageerror: ${error.message}`));
  return errors;
}

test.describe.serial("#666 escala de Inicio (50/100/300 pedidos activos)", () => {
  for (const volume of VOLUMES) {
    test(`Inicio con ${volume} pedidos: primera vista utilizable y navegación Inicio ↔ Pedidos`, async ({ page }) => {
      const errors = collectErrors(page);
      await seedVolume(volume);
      const t0 = Date.now();
      await signIn(page, ADMIN_EMAIL, "password123");
      await ensureStoreActive(page, "Olivia");
      await gotoClean(page, "/");
      // First USABLE view: header + the pedidos section with its counter and
      // the first card's action (the operator can already act).
      await expect(page.getByRole("heading", { name: "Pedidos activos" })).toBeVisible({ timeout: 30_000 });
      await page.locator("main button", { hasText: /^(Cotizar|Confirmar|Preparar|Marcar listo|Entregar|Cobrar|Abonar)$/ }).first().waitFor({ state: "visible", timeout: 30_000 });
      const firstUsableMs = Date.now() - t0;
      // The counter is honest at this volume (≥ the fixture's own orders).
      await expect(page.getByText(new RegExp(`^${volume}\\+?`), { exact: false }).first()).toBeVisible();
      // Inicio → Pedidos (SPA navigation): open the Ventas group, then the
      // leaf (sidebar leaves are buttons, not links).
      const tNav = Date.now();
      await page.getByRole("button", { name: /Ventas ▾/ }).click();
      await page.getByRole("button", { name: "Pedidos", exact: true }).click();
      await expect(page.getByRole("heading", { name: "Pedidos", exact: true })).toBeVisible({ timeout: 30_000 });
      const toPedidosMs = Date.now() - tNav;
      // Pedidos → Inicio: the browser BACK restores the exact SPA view.
      const tBack = Date.now();
      await page.goBack();
      await expect(page.getByRole("heading", { name: "Pedidos activos" })).toBeVisible({ timeout: 30_000 });
      const backMs = Date.now() - tBack;
      console.log(`[#666] volumen=${volume} login→Inicio utilizable=${firstUsableMs}ms · Inicio→Pedidos=${toPedidosMs}ms · Pedidos→Inicio=${backMs}ms`);
      expect(errors, `errores de página: ${errors.join(" | ")}`).toHaveLength(0);
    });
  }
});
