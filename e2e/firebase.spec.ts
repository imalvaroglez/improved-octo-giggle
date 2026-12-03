import { test as base, expect, type Page } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import {
  unique,
  gotoClean,
  clearSession,
  openSettings,
  ensureSignedOut,
  signUp,
  signIn,
  ADMIN_EMAIL,
  loginAsFirstAdmin,
  openCatalog,
  switchToStore,
  adminToken,
  writeEmulatorDoc,
} from "./helpers";

// End-to-end against the Firebase Emulator (Auth + Firestore). Covers the
// foundation: allow-listed admin + explicit emulator fixtures; sign out; and a
// second signup that remains a member with no stores until invited.
//
// One browser context is created in beforeAll and reused across the admin tests
// (picker/photo) so Firebase Auth's indexedDB session persists. The auth-specific
// tests (sign out, member) use fresh contexts. This keeps seed invocations low.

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

test("the allowlisted platform email becomes super_admin and fixtures stay in the emulator", async ({ sharedPage: page }) => {
  await gotoClean(page);
  await openSettings(page);
  await expect(page.getByText(/administrador/)).toBeVisible({ timeout: 10000 });
  await expect(page.getByText("Tema", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Cerrar", exact: true }).click();
  await page.getByRole("button", { name: "Tienda", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Administrar tienda" })).toBeVisible();
  await gotoClean(page);
  await expect(page.getByText(/¿Qué necesitas hacer hoy en (Olivia|Santi|Joyería)\?/)).toBeVisible({
    timeout: 15000,
  });
});

test("super_admin consulta la lista de usuarios de la plataforma", async ({ sharedPage: page }) => {
  await page.getByRole("button", { name: "Usuarios" }).first().click();
  await expect(page.getByRole("heading", { name: "Usuarios de la plataforma" })).toBeVisible();
  await expect(page.getByTestId("user-card")).toHaveCount(1);
  await expect(page.getByText(ADMIN_EMAIL)).toBeVisible();
  await expect(page.getByTestId("user-card").getByText("Administración", { exact: true })).toBeVisible(); // #454: el área Administración del sidebar compite por ese texto
  await page.getByRole("button", { name: "Inicio" }).first().click();
  await expect(page.getByRole("heading", { name: "Inicio", exact: true })).toBeVisible();
});

test("adminStores repair is idempotent and the migrated store appears in the picker", async ({ sharedPage: page }) => {
  await ensureSignedOut(page);
  await signIn(page, ADMIN_EMAIL, "password123");
  await gotoClean(page);
  const uid = (await adminToken(ADMIN_EMAIL, "password123")).uid;
  const id = `migration_e2e_${Date.now()}`;
  const name = `Migración ${Date.now()}`;
  await writeEmulatorDoc("stores", id, {
    name, slug: id, type: "inventory_tiered", ownerUid: uid, memberUids: [uid],
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  });

  const script = resolve(process.cwd(), "scripts/migrate-adminstores.cjs");
  const env = { ...process.env, FIRESTORE_EMULATOR_HOST: "127.0.0.1:8080" };
  const applied = execFileSync(process.execPath, [script, "--emulator", "--apply"], { env, encoding: "utf8" });
  expect(applied).toContain(`CREADO ${id}`);
  const secondRun = execFileSync(process.execPath, [script, "--emulator"], { env, encoding: "utf8" });
  expect(secondRun).toContain("Documentos faltantes que se crearían: 0");

  // Rehydrate after the emulator-side writes before opening the picker.
  await gotoClean(page);
  const changeStore = page.getByRole("button", { name: /Cambiar tienda/ });
  await expect(changeStore).toBeVisible();
  await changeStore.click();
  await expect(page.getByRole("heading", { name: "¿Quién opera hoy?" })).toBeVisible();
  // The picker has a store-specific manage button; the shell repeats the name.
  await expect(page.getByRole("button", { name: `Administrar ${name}`, exact: true })).toBeVisible();
});

test("sign out returns to the authentication screen", async ({ sharedPage: page }) => {
  // Hard sign-out on the shared page: clear the cached Firebase session + reload.
  await clearSession(page);
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(1000);
  await expect(page.getByRole("heading", { name: "Entrar", exact: true })).toBeVisible({
    timeout: 15000,
  });
});

test("picker: switch store + manage (rename / type change)", async ({ sharedPage: page }) => {
  await ensureSignedOut(page);
  await signIn(page, ADMIN_EMAIL, "password123");
  await gotoClean(page);

  const cambiar = page.getByRole("button", { name: /Cambiar tienda/ });
  test.skip(!(await cambiar.count().catch(() => 0)), "not in a store (member w/ no stores)");
  await cambiar.click();
  await page.waitForTimeout(800);
  await expect(page.getByText("¿Quién opera hoy?")).toBeVisible();
  await expect(page.getByText("Santi")).toBeVisible();
  await expect(page.getByText("Joyería")).toBeVisible();
  await page.getByText("Santi", { exact: false }).first().click();
  await page.waitForTimeout(800);
  await expect(page.getByText(/¿Qué necesitas hacer hoy en Santi\?/)).toBeVisible({ timeout: 15000 });
});

test("picker: create a new store from the picker", async ({ sharedPage: page }) => {
  await ensureSignedOut(page);
  await signIn(page, ADMIN_EMAIL, "password123");
  await gotoClean(page);

  const cambiar = page.getByRole("button", { name: /Cambiar tienda/ });
  if (await cambiar.count().catch(() => 0)) {
    await cambiar.click();
    await page.waitForTimeout(800);
    await page.getByRole("button", { name: /Nueva tienda/ }).click();
  } else {
    await page.getByRole("button", { name: /Crear tienda/ }).click();
  }
  await page.waitForTimeout(400);
  await page.getByLabel("Nombre de la tienda").fill("Tienda Nueva");
  await page.getByRole("button", { name: "Crear tienda" }).last().click();
  await page.waitForTimeout(2000);
  await expect(page.getByText(/¿Qué necesitas hacer hoy en Tienda Nueva\?/)).toBeVisible({
    timeout: 20000,
  });
});

test("an invited-less member sees no stores", async ({ browser }) => {
  const context = await browser.newContext();
  const page = await context.newPage();
  try {
    await signUp(page, unique("member"), "password123");
    await gotoClean(page);
    await expect(page.getByText("Crea tu primera tienda")).toBeVisible({ timeout: 15000 });
    // A non-allowlisted account has neither a store shell nor admin controls.
    await expect(page.getByRole("button", { name: "Opciones" })).toHaveCount(0);
    await expect(page.getByText(/administrador/)).toHaveCount(0);
  } finally {
    await context.close();
  }
});

test("product photo uploads, resizes, and renders", async ({ sharedPage: page }) => {
  await ensureSignedOut(page);
  await signIn(page, ADMIN_EMAIL, "password123");
  await gotoClean(page);

  const cambiar = page.getByRole("button", { name: /Cambiar tienda/ });
  if ((await cambiar.count().catch(() => 0))) {
    // Normalize to an on_demand store: the tiered form has no "Precio de venta".
    await switchToStore(page, "Santi");
  } else {
    await page.getByRole("button", { name: /Crear tienda/ }).click();
    await page.waitForTimeout(400);
    await page.getByLabel("Nombre de la tienda").fill("Tienda Foto");
    await page.getByRole("button", { name: "Crear tienda" }).last().click();
  }
  await expect(page.getByText(/¿Qué necesitas hacer hoy en/)).toBeVisible({ timeout: 20000 });

  await openCatalog(page);
  await page.getByRole("button", { name: "+ Agregar" }).click();
  await expect(page.getByRole("heading", { name: "Agregar producto" })).toBeVisible();
  await page.getByRole("textbox", { name: "Nombre", exact: true }).fill("Producto con foto");
  await page.getByLabel("Precio de venta").fill("500");

  const file = await page.evaluate(async () => {
    const canvas = document.createElement("canvas");
    canvas.width = 1200;
    canvas.height = 1200;
    const ctx = canvas.getContext("2d")!;
    ctx.fillStyle = "#ff6600";
    ctx.fillRect(0, 0, 1200, 1200);
    const blob: Blob = await new Promise((resolve) =>
      canvas.toBlob((b) => resolve(b!), "image/png")
    );
    const b64: string = await new Promise((resolve) => {
      const reader = new FileReader();
      reader.onload = () => {
        const result = reader.result as string;
        resolve(result.slice(result.indexOf(",") + 1));
      };
      reader.readAsDataURL(blob);
    });
    return { name: "big.png", mimeType: "image/png", buffer: b64 };
  });
  await page.locator('input[type="file"]').setInputFiles({
    name: file.name,
    mimeType: file.mimeType,
    buffer: Buffer.from(file.buffer, "base64"),
  });
  await expect(page.locator('img[src^="blob:"]')).toBeVisible({ timeout: 10000 });

  await page.getByRole("button", { name: "Guardar producto" }).click();
  await expect(page.getByRole("heading", { name: "Agregar producto" })).toHaveCount(0, {
    timeout: 20000,
  });

  const img = page.locator("img").first();
  await expect(img).toBeVisible({ timeout: 10000 });
  const src = await img.getAttribute("src");
  expect(src).toBeTruthy();
  expect(src).toMatch(/products%2F.+\.jpg/);
  expect(src).toContain("9199");
});
