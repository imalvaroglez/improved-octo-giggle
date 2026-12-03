// #524 — manual stock movements end-to-end against the REAL rules + auth +
// functions emulators: Surtir moves available warehouse pieces to the point
// (with the operator-confirmed label price and known cost as evidence);
// Retirar returns sellable pieces to their exact variant (FIFO over entries).
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { initializeTestEnvironment, type RulesTestEnvironment } from "@firebase/rules-unit-testing";
import { connectFirestoreEmulator, doc, getDoc, setDoc } from "firebase/firestore";
import { initializeFirestore } from "firebase/firestore";
import { initializeApp, type FirebaseApp } from "firebase/app";
import { connectAuthEmulator, createUserWithEmailAndPassword, getAuth } from "firebase/auth";
import { connectFunctionsEmulator, getFunctions, httpsCallable } from "firebase/functions";
import { readFileSync } from "node:fs";

const holder = vi.hoisted(() => ({ db: null as any }));
vi.mock("./config", () => ({
  getFirebase: () => ({ db: holder.db }),
  isFirebaseConfigured: () => true,
  FIREBASE_EMULATOR_ENABLED: true,
}));

let env: RulesTestEnvironment;

async function emulatedClientApp(name: string): Promise<{ app: FirebaseApp; uid: string }> {
  const app = initializeApp(
    { projectId: "store-os-dev", apiKey: "demo-api-key", authDomain: "store-os-dev.firebaseapp.com" },
    name
  );
  const auth = getAuth(app);
  connectAuthEmulator(auth, `http://${process.env.FIREBASE_AUTH_EMULATOR_HOST ?? "127.0.0.1:9099"}`, { disableWarnings: true });
  const created = await createUserWithEmailAndPassword(auth, `${name}-${Date.now()}@example.test`, "password123");
  const db = initializeFirestore(app, { experimentalAutoDetectLongPolling: true });
  const [fsHost, fsPort] = (process.env.FIRESTORE_EMULATOR_HOST ?? "127.0.0.1:8080").split(":");
  connectFirestoreEmulator(db, fsHost, Number(fsPort));
  return { app, uid: created.user.uid };
}

const NOW = "2026-11-22T12:00:00.000Z";
const PT = "pt-store__mostrador";

async function callStock(app: FirebaseApp, name: string, data: Record<string, unknown>) {
  const fns = getFunctions(app, "us-east1");
  const [fnHost, fnPort] = (process.env.FUNCTIONS_EMULATOR_HOST ?? "127.0.0.1:5001").split(":");
  connectFunctionsEmulator(fns, fnHost, Number(fnPort));
  return httpsCallable(fns, name)(data);
}

describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)("#524 surtir del almacén y retirar (callables)", () => {
  let operator: { app: FirebaseApp; uid: string };
  let outsider: { app: FirebaseApp; uid: string };

  beforeAll(async () => {
    env = await initializeTestEnvironment({
      projectId: "store-os-dev",
      firestore: { rules: readFileSync("firestore.rules", "utf8") },
    });
    operator = await emulatedClientApp(`stk-op-${Date.now()}`);
    outsider = await emulatedClientApp(`stk-out-${Date.now()}`);
    await env.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      await setDoc(doc(fs, "users/tx-user"), { role: "member" });
      await setDoc(doc(fs, "adminStores/pt-store"), { ownerUid: "tx-user", memberUids: ["tx-user", operator.uid] });
      await setDoc(doc(fs, "points/" + PT), {
        id: PT, storeId: "pt-store", name: "Mostrador centro", active: true,
        priceTierId: "t_retail", commissionRate: 0.2, createdAt: NOW, updatedAt: NOW,
      });
      await setDoc(doc(fs, "products/p1"), {
        storeId: "pt-store", name: "Perfume", sku: "P1", category: "perfume", isPublic: true,
        cost: 400, prices: { t_retail: 950 }, quantityOnHand: 6, createdAt: NOW, updatedAt: NOW,
      });
      await setDoc(doc(fs, "products/p2"), {
        storeId: "pt-store", name: "Cartera", sku: "P2", category: "other", isPublic: true,
        variants: [{ id: "v-cafe", color: "Café", quantityOnHand: 4, cost: 300, createdAt: NOW, updatedAt: NOW }],
        createdAt: NOW, updatedAt: NOW,
      });
      // Existing point stock for the retiro tests: 3 perfumes at $950.
      await setDoc(doc(fs, "pointEntries/pe-prev"), {
        id: "pe-prev", storeId: "pt-store", pointId: PT, productId: "p1", productName: "Perfume",
        entryDate: "2026-11-01", quantity: 3, consumedQty: 0, markedPriceCents: 95000,
        unitCostCents: 40000, createdAt: NOW, updatedAt: NOW,
      });
    });
    holder.db = env.authenticatedContext("tx-user").firestore();
  });
  afterAll(async () => {
    await env?.cleanup();
  });

  it("surtir descuenta el almacén y crea entradas con el precio confirmado y el costo conocido", async () => {
    const res = await callStock(operator.app, "stockPointFromWarehouse", {
      storeId: "pt-store", pointId: PT, intentId: "sur-1", physicalDate: "2026-11-22",
      lines: [
        { productId: "p1", qty: 2, markedPriceCents: 95000, unitCostCents: 40000 },
        { productId: "p2", variantId: "v-cafe", qty: 1, markedPriceCents: 68000 },
      ],
    });
    expect(res.data).toMatchObject({ stocked: true, entryCount: 2, units: 3 });
    const perfume = (await getDoc(doc(holder.db, "products/p1"))).data()!;
    expect(perfume.quantityOnHand).toBe(4); // 6 − 2
    const cartera = (await getDoc(doc(holder.db, "products/p2"))).data()!;
    expect(cartera.variants[0].quantityOnHand).toBe(3); // 4 − 1
    const e1 = (await getDoc(doc(holder.db, "pointEntries/pe_sur-1_0"))).data()!;
    expect(e1).toMatchObject({
      storeId: "pt-store", pointId: PT, productId: "p1", productName: "Perfume",
      entryDate: "2026-11-22", quantity: 2, consumedQty: 0, markedPriceCents: 95000,
      unitCostCents: 40000, originOperationId: "surt_sur-1",
    });
    const e2 = (await getDoc(doc(holder.db, "pointEntries/pe_sur-1_1"))).data()!;
    expect(e2).toMatchObject({ productId: "p2", variantId: "v-cafe", variantColor: "Café", quantity: 1, markedPriceCents: 68000 });
    expect(e2.unitCostCents).toBe(30000); // costo del color como evidencia
    const op = (await getDoc(doc(holder.db, "pointOperations/surt_sur-1"))).data()!;
    expect(op).toMatchObject({ kind: "surtido", units: 3, physicalDate: "2026-11-22" });
  });

  it("reintentar el MISMO intento y la MISMA carga no duplica nada; otra carga con ese intento se rechaza (#617)", async () => {
    const res = await callStock(operator.app, "stockPointFromWarehouse", {
      storeId: "pt-store", pointId: PT, intentId: "sur-1", physicalDate: "2026-11-22",
      lines: [
        { productId: "p1", qty: 2, markedPriceCents: 95000, unitCostCents: 40000 },
        { productId: "p2", variantId: "v-cafe", qty: 1, markedPriceCents: 68000 },
      ],
    });
    expect(res.data).toMatchObject({ stocked: false, alreadyStocked: true, units: 3 });
    // Una carga distinta bajo el mismo intento no se bendice como «ya aplicado».
    await expect(callStock(operator.app, "stockPointFromWarehouse", {
      storeId: "pt-store", pointId: PT, intentId: "sur-1", physicalDate: "2026-11-22",
      lines: [{ productId: "p1", qty: 2, markedPriceCents: 95000, unitCostCents: 40000 }],
    })).rejects.toMatchObject({ code: "functions/already-exists" });
    const perfume = (await getDoc(doc(holder.db, "products/p1"))).data()!;
    expect(perfume.quantityOnHand).toBe(4);
  });

  it("surtir más de lo disponible en almacén se rechaza y no mueve nada", async () => {
    await expect(callStock(operator.app, "stockPointFromWarehouse", {
      storeId: "pt-store", pointId: PT, intentId: "sur-2", physicalDate: "2026-11-22",
      lines: [{ productId: "p1", qty: 99, markedPriceCents: 95000 }],
    })).rejects.toThrow(/almac[eé]n/i);
    const perfume = (await getDoc(doc(holder.db, "products/p1"))).data()!;
    expect(perfume.quantityOnHand).toBe(4);
    expect((await getDoc(doc(holder.db, "pointOperations/surt_sur-2"))).exists()).toBe(false);
  });

  it("retirar devuelve piezas a su variante exacta y consume las entradas FIFO", async () => {
    const res = await callStock(operator.app, "withdrawFromPoint", {
      storeId: "pt-store", pointId: PT, intentId: "ret-1",
      lines: [{ productId: "p1", qty: 2 }],
    });
    expect(res.data).toMatchObject({ withdrawn: true, units: 2 });
    // La entrada previa (más antigua) se consume primero.
    const prev = (await getDoc(doc(holder.db, "pointEntries/pe-prev"))).data()!;
    expect(prev.consumedQty).toBe(2);
    const surtida = (await getDoc(doc(holder.db, "pointEntries/pe_sur-1_0"))).data()!;
    expect(surtida.consumedQty).toBe(0);
    const perfume = (await getDoc(doc(holder.db, "products/p1"))).data()!;
    expect(perfume.quantityOnHand).toBe(6); // 4 + 2 devueltas
    const op = (await getDoc(doc(holder.db, "pointOperations/reti_ret-1"))).data()!;
    expect(op).toMatchObject({ kind: "retiro", units: 2 });
    expect(op.entryAllocations).toEqual([{ entryId: "pe-prev", quantity: 2 }]);
  });

  it("retirar más de lo que hay en el punto se rechaza sin cambios", async () => {
    await expect(callStock(operator.app, "withdrawFromPoint", {
      storeId: "pt-store", pointId: PT, intentId: "ret-2",
      lines: [{ productId: "p2", variantId: "v-cafe", qty: 5 }],
    })).rejects.toThrow(/retirar/i);
    const cartera = (await getDoc(doc(holder.db, "products/p2"))).data()!;
    expect(cartera.variants[0].quantityOnHand).toBe(3);
  });


  // --- Dictamen QA #524 (22-nov) — Crítico 1: multi-line moves of the SAME
  // design must accumulate; each line rebuilt the variants array from the
  // ORIGINAL snapshot, so the second write erased the first (silent drift).
  it("surtir dos colores del mismo diseño en UN diálogo descuenta AMBAS variantes (repro QA)", async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      await setDoc(doc(fs, "products/p3"), {
        storeId: "pt-store", name: "Cinturón", sku: "P3", category: "other", isPublic: true,
        variants: [
          { id: "v-cafe", color: "Café", quantityOnHand: 4, cost: 300, createdAt: NOW, updatedAt: NOW },
          { id: "v-negra", color: "Negra", quantityOnHand: 5, cost: 300, createdAt: NOW, updatedAt: NOW },
        ],
        createdAt: NOW, updatedAt: NOW,
      });
    });
    const res = await callStock(operator.app, "stockPointFromWarehouse", {
      storeId: "pt-store", pointId: PT, intentId: "sur-multi", physicalDate: "2026-11-22",
      lines: [
        { productId: "p3", variantId: "v-cafe", qty: 3, markedPriceCents: 68000 },
        { productId: "p3", variantId: "v-negra", qty: 2, markedPriceCents: 68000 },
      ],
    });
    expect(res.data).toMatchObject({ stocked: true, entryCount: 2, units: 5 });
    const p3 = (await getDoc(doc(holder.db, "products/p3"))).data()!;
    expect(p3.variants.find((v: { id: string; quantityOnHand?: number }) => v.id === "v-cafe").quantityOnHand).toBe(1); // 4 − 3
    expect(p3.variants.find((v: { id: string; quantityOnHand?: number }) => v.id === "v-negra").quantityOnHand).toBe(3); // 5 − 2
  });

  it("líneas duplicadas de la MISMA variante acumulan el guard: rechazo sin existencias negativas ni deriva", async () => {
    // v-cafe only has 1 left after the previous test: 1 + 1 must NOT fit.
    await expect(callStock(operator.app, "stockPointFromWarehouse", {
      storeId: "pt-store", pointId: PT, intentId: "sur-dup", physicalDate: "2026-11-22",
      lines: [
        { productId: "p3", variantId: "v-cafe", qty: 1, markedPriceCents: 68000 },
        { productId: "p3", variantId: "v-cafe", qty: 1, markedPriceCents: 68000 },
      ],
    })).rejects.toThrow(/almac[eé]n/i);
    const p3 = (await getDoc(doc(holder.db, "products/p3"))).data()!;
    expect(p3.variants.find((v: { id: string; quantityOnHand?: number }) => v.id === "v-cafe").quantityOnHand).toBe(1); // intact
    expect((await getDoc(doc(holder.db, "pointOperations/surt_sur-dup"))).exists()).toBe(false);
  });

  it("producto simple: líneas duplicadas acumulan el guard del estante (sin negativos vía increment)", async () => {
    // p1 is back at 6 here (the earlier retiro returned its 2 pieces): each
    // line fits alone (4 ≤ 6, 3 ≤ 6) but 4 + 3 must NOT.
    await expect(callStock(operator.app, "stockPointFromWarehouse", {
      storeId: "pt-store", pointId: PT, intentId: "sur-dup-plain", physicalDate: "2026-11-22",
      lines: [
        { productId: "p1", qty: 4, markedPriceCents: 95000 },
        { productId: "p1", qty: 3, markedPriceCents: 95000 },
      ],
    })).rejects.toThrow(/almac[eé]n/i);
    const perfume = (await getDoc(doc(holder.db, "products/p1"))).data()!;
    expect(perfume.quantityOnHand).toBe(6); // intact — no negative drift
  });

  it("retirar dos colores del mismo diseño en UN diálogo devuelve AMBAS variante exactas", async () => {
    const res = await callStock(operator.app, "withdrawFromPoint", {
      storeId: "pt-store", pointId: PT, intentId: "wd-multi", physicalDate: "2026-11-22",
      lines: [
        { productId: "p3", variantId: "v-cafe", qty: 1 },
        { productId: "p3", variantId: "v-negra", qty: 1 },
      ],
    });
    expect(res.data).toMatchObject({ withdrawn: true, units: 2 });
    const p3 = (await getDoc(doc(holder.db, "products/p3"))).data()!;
    expect(p3.variants.find((v: { id: string; quantityOnHand?: number }) => v.id === "v-cafe").quantityOnHand).toBe(2); // 1 + 1
    expect(p3.variants.find((v: { id: string }) => v.id === "v-negra").quantityOnHand).toBe(4); // 3 + 1
  });

  // --- Dictamen QA r2 (22-nov) — Mayor: withdrawing entries of a variant
  // whose design NO LONGER sells per color must FAIL CLOSED (the accumulator
  // regression restored increment(0) and the pieces vanished silently).
  it("retirar piezas de un diseño convertido a simple se rechaza: nada cambia (repro QA r2)", async () => {
    await callStock(operator.app, "stockPointFromWarehouse", {
      storeId: "pt-store", pointId: PT, intentId: "sur-conv", physicalDate: "2026-11-22",
      lines: [{ productId: "p2", variantId: "v-cafe", qty: 3, markedPriceCents: 68000 }],
    });
    // Fer disables «Se vende por color» in Productos — the design goes simple.
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "products/p2"), {
        storeId: "pt-store", name: "Cartera", sku: "P2", category: "other", isPublic: true,
        cost: 300, prices: { t_retail: 680 }, quantityOnHand: 2,
        createdAt: NOW, updatedAt: NOW,
      });
    });
    await expect(callStock(operator.app, "withdrawFromPoint", {
      storeId: "pt-store", pointId: PT, intentId: "wd-conv", physicalDate: "2026-11-22",
      lines: [{ productId: "p2", variantId: "v-cafe", qty: 3 }],
    })).rejects.toThrow(/dej[oó] de venderse por color|variante/i);
    // NOTHING changed: the shelf stays as the conversion left it, the point
    // entry is intact and no operation was registered.
    const product = (await getDoc(doc(holder.db, "products/p2"))).data()!;
    expect(product.quantityOnHand).toBe(2);
    expect(product.variants).toBeUndefined();
    const entry = (await getDoc(doc(holder.db, "pointEntries/pe_sur-conv_0"))).data()!;
    expect(entry.consumedQty).toBe(0);
    expect((await getDoc(doc(holder.db, "pointOperations/wd_wd-conv"))).exists()).toBe(false);
  });

  it("retiro con una línea válida y otra incompatible: TODA la operación se rechaza sin cambios parciales", async () => {
    // p1 (plain) has a valid pending entry; p2's variant entry is now
    // incompatible after the conversion above.
    // Snapshot BEFORE: whatever earlier tests left on the valid dimension.
    const beforeEntry = (await getDoc(doc(holder.db, "pointEntries/pe-prev"))).data()!;
    const beforeShelf = (await getDoc(doc(holder.db, "products/p1"))).data()!;
    await expect(callStock(operator.app, "withdrawFromPoint", {
      storeId: "pt-store", pointId: PT, intentId: "wd-mixed", physicalDate: "2026-11-22",
      lines: [
        { productId: "p1", qty: 1 }, // válida: consume de pe-prev
        { productId: "p2", variantId: "v-cafe", qty: 1 }, // incompatible
      ],
    })).rejects.toThrow(/dej[oó] de venderse por color|variante/i);
    // The VALID line was not applied either: entry, shelf and op unchanged.
    const prev = (await getDoc(doc(holder.db, "pointEntries/pe-prev"))).data()!;
    expect(prev.consumedQty).toBe(beforeEntry.consumedQty);
    const perfume = (await getDoc(doc(holder.db, "products/p1"))).data()!;
    expect(perfume.quantityOnHand).toBe(beforeShelf.quantityOnHand);
    expect((await getDoc(doc(holder.db, "pointOperations/wd_wd-mixed"))).exists()).toBe(false);
  });

  // M2 (dictamen r2): two withdrawal lines of the SAME variant accumulate.
  it("M2: retirar dos líneas de la MISMA variante devuelve el total a su estante exacto", async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      await setDoc(doc(fs, "products/p4"), {
        storeId: "pt-store", name: "Bufanda", sku: "P4", category: "other", isPublic: true,
        variants: [{ id: "v-roja", color: "Roja", quantityOnHand: 0, cost: 150, createdAt: NOW, updatedAt: NOW }],
        createdAt: NOW, updatedAt: NOW,
      });
      await setDoc(doc(fs, "pointEntries/pe-m2"), {
        id: "pe-m2", storeId: "pt-store", pointId: PT, productId: "p4", productName: "Bufanda",
        variantId: "v-roja", variantColor: "Roja",
        entryDate: "2026-11-22", quantity: 5, consumedQty: 0, markedPriceCents: 40000,
        unitCostCents: 15000, createdAt: NOW, updatedAt: NOW,
      });
    });
    const res = await callStock(operator.app, "withdrawFromPoint", {
      storeId: "pt-store", pointId: PT, intentId: "wd-samevar", physicalDate: "2026-11-22",
      lines: [
        { productId: "p4", variantId: "v-roja", qty: 2 },
        { productId: "p4", variantId: "v-roja", qty: 3 },
      ],
    });
    expect(res.data).toMatchObject({ withdrawn: true, units: 5 });
    const p4 = (await getDoc(doc(holder.db, "products/p4"))).data()!;
    expect(p4.variants.find((v: { id: string }) => v.id === "v-roja").quantityOnHand).toBe(5);
    const entry = (await getDoc(doc(holder.db, "pointEntries/pe-m2"))).data()!;
    expect(entry.consumedQty).toBe(5);
  });

  it("una operadora ajena a la tienda no puede mover mercancía", async () => {
    await expect(callStock(outsider.app, "stockPointFromWarehouse", {
      storeId: "pt-store", pointId: PT, intentId: "sur-x", physicalDate: "2026-11-22",
      lines: [{ productId: "p1", qty: 1, markedPriceCents: 95000 }],
    })).rejects.toThrow();
    await expect(callStock(outsider.app, "withdrawFromPoint", {
      storeId: "pt-store", pointId: PT, intentId: "ret-x",
      lines: [{ productId: "p1", qty: 1 }],
    })).rejects.toThrow();
  });

  // --- #461: tallas del mismo color. El estante vive en
  // sizes[].quantityOnHand; cada movimiento toca SÓLO la combinación exacta.
  it("#461 surtir dos tallas del mismo color descuenta cada talla exacta y crea entradas con identidad", async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      await setDoc(doc(fs, "products/p5"), {
        storeId: "pt-store", name: "Anillo Sol", sku: "AN", category: "jewelry", isPublic: true,
        variants: [{
          id: "v-dorado", color: "Dorado",
          sizes: [
            { id: "s6", size: "6", sku: "AN-D-6", quantityOnHand: 5, cost: 250, createdAt: NOW, updatedAt: NOW },
            { id: "s5", size: "5", sku: "AN-D-5", quantityOnHand: 3, cost: 260, createdAt: NOW, updatedAt: NOW },
          ],
          createdAt: NOW, updatedAt: NOW,
        }],
        createdAt: NOW, updatedAt: NOW,
      });
    });
    const res = await callStock(operator.app, "stockPointFromWarehouse", {
      storeId: "pt-store", pointId: PT, intentId: "sur-size-1", physicalDate: "2026-11-22",
      lines: [
        { productId: "p5", variantId: "v-dorado", variantSizeId: "s6", qty: 2, markedPriceCents: 50000 },
        { productId: "p5", variantId: "v-dorado", variantSizeId: "s5", qty: 1, markedPriceCents: 50000 },
      ],
    });
    expect(res.data).toMatchObject({ stocked: true, entryCount: 2, units: 3 });
    const anillo = (await getDoc(doc(holder.db, "products/p5"))).data()!;
    const dorado = anillo.variants[0];
    // Cada talla movió SÓLO su estante…
    expect(dorado.sizes.find((s: { id: string }) => s.id === "s6").quantityOnHand).toBe(3); // 5 − 2
    expect(dorado.sizes.find((s: { id: string }) => s.id === "s5").quantityOnHand).toBe(2); // 3 − 1
    // …y el nivel del color no se escribe (sigue siendo la referencia derivada).
    expect(dorado.quantityOnHand).toBeUndefined();
    // Las entradas conservan la identidad exacta y el costo CONFIRMADO de su talla.
    const e6 = (await getDoc(doc(holder.db, "pointEntries/pe_sur-size-1_0"))).data()!;
    expect(e6).toMatchObject({
      productId: "p5", variantId: "v-dorado", variantColor: "Dorado",
      variantSizeId: "s6", variantSize: "6", variantSizeSku: "AN-D-6",
      quantity: 2, markedPriceCents: 50000, unitCostCents: 25000,
    });
    const e5 = (await getDoc(doc(holder.db, "pointEntries/pe_sur-size-1_1"))).data()!;
    expect(e5).toMatchObject({ variantSizeId: "s5", variantSize: "5", unitCostCents: 26000 });
  });

  it("#461 reintentar el mismo surtido con tallas no duplica piezas", async () => {
    const res = await callStock(operator.app, "stockPointFromWarehouse", {
      storeId: "pt-store", pointId: PT, intentId: "sur-size-1", physicalDate: "2026-11-22",
      lines: [
        { productId: "p5", variantId: "v-dorado", variantSizeId: "s6", qty: 2, markedPriceCents: 50000 },
        { productId: "p5", variantId: "v-dorado", variantSizeId: "s5", qty: 1, markedPriceCents: 50000 },
      ],
    });
    expect(res.data).toMatchObject({ stocked: false, alreadyStocked: true, units: 3 });
    const anillo = (await getDoc(doc(holder.db, "products/p5"))).data()!;
    expect(anillo.variants[0].sizes.find((s: { id: string }) => s.id === "s6").quantityOnHand).toBe(3);
  });

  it("#461 surtir más piezas que la talla se rechaza aunque el COLOR alcance", async () => {
    // s5 tiene 2; el color en total tiene 5. Pedir 4 de la talla 5 no cabe.
    await expect(callStock(operator.app, "stockPointFromWarehouse", {
      storeId: "pt-store", pointId: PT, intentId: "sur-size-2", physicalDate: "2026-11-22",
      lines: [{ productId: "p5", variantId: "v-dorado", variantSizeId: "s5", qty: 4, markedPriceCents: 50000 }],
    })).rejects.toThrow(/talla|almac[eé]n/i);
    const anillo = (await getDoc(doc(holder.db, "products/p5"))).data()!;
    const dorado = anillo.variants[0];
    expect(dorado.sizes.find((s: { id: string }) => s.id === "s5").quantityOnHand).toBe(2);
    expect(dorado.sizes.find((s: { id: string }) => s.id === "s6").quantityOnHand).toBe(3);
    expect((await getDoc(doc(holder.db, "pointOperations/surt_sur-size-2"))).exists()).toBe(false);
  });

  it("#461 una talla inexistente o un color sin tallas detienen el surtido explicando", async () => {
    await expect(callStock(operator.app, "stockPointFromWarehouse", {
      storeId: "pt-store", pointId: PT, intentId: "sur-size-3", physicalDate: "2026-11-22",
      lines: [{ productId: "p5", variantId: "v-dorado", variantSizeId: "s-fantasma", qty: 1, markedPriceCents: 50000 }],
    })).rejects.toThrow(/talla/i);
    await expect(callStock(operator.app, "stockPointFromWarehouse", {
      storeId: "pt-store", pointId: PT, intentId: "sur-size-4", physicalDate: "2026-11-22",
      // p3 (Cinturón) sigue vendiendo por color SIN tallas: la talla no existe ahí.
      lines: [{ productId: "p3", variantId: "v-negra", variantSizeId: "s6", qty: 1, markedPriceCents: 68000 }],
    })).rejects.toThrow(/talla/i);
    const anillo = (await getDoc(doc(holder.db, "products/p5"))).data()!;
    expect(anillo.variants[0].sizes.find((s: { id: string }) => s.id === "s6").quantityOnHand).toBe(3);
  });

  it("#461 líneas duplicadas de la MISMA talla acumulan el guard (sin deriva)", async () => {
    // s6 tiene 3: 2 + 2 no cabe junto.
    await expect(callStock(operator.app, "stockPointFromWarehouse", {
      storeId: "pt-store", pointId: PT, intentId: "sur-size-5", physicalDate: "2026-11-22",
      lines: [
        { productId: "p5", variantId: "v-dorado", variantSizeId: "s6", qty: 2, markedPriceCents: 50000 },
        { productId: "p5", variantId: "v-dorado", variantSizeId: "s6", qty: 2, markedPriceCents: 50000 },
      ],
    })).rejects.toThrow(/talla|almac[eé]n/i);
    const anillo = (await getDoc(doc(holder.db, "products/p5"))).data()!;
    expect(anillo.variants[0].sizes.find((s: { id: string }) => s.id === "s6").quantityOnHand).toBe(3);
  });

  it("#461 surtir sin talla de un color CON tallas mueve el estante «sin talla» del color", async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      await setDoc(doc(fs, "products/p6"), {
        storeId: "pt-store", name: "Aretón", sku: "AR", category: "jewelry", isPublic: true,
        variants: [{
          id: "v-oro", color: "Oro",
          quantityOnHand: 4, // piezas contadas antes de activar tallas
          sizes: [
            { id: "s-ch", size: "Chica", sku: "AR-O-CH", quantityOnHand: 2, cost: 100, createdAt: NOW, updatedAt: NOW },
          ],
          createdAt: NOW, updatedAt: NOW,
        }],
        createdAt: NOW, updatedAt: NOW,
      });
    });
    const res = await callStock(operator.app, "stockPointFromWarehouse", {
      storeId: "pt-store", pointId: PT, intentId: "sur-size-6", physicalDate: "2026-11-22",
      lines: [{ productId: "p6", variantId: "v-oro", qty: 2, markedPriceCents: 30000 }],
    });
    expect(res.data).toMatchObject({ stocked: true, units: 2 });
    const areton = (await getDoc(doc(holder.db, "products/p6"))).data()!;
    // La línea sin talla movió el estante sin-talla del color, no la talla.
    expect(areton.variants[0].quantityOnHand).toBe(2);
    expect(areton.variants[0].sizes[0].quantityOnHand).toBe(2);
  });

  it("#461 retirar devuelve cada talla a su combinación exacta (FIFO por dimensión)", async () => {
    const res = await callStock(operator.app, "withdrawFromPoint", {
      storeId: "pt-store", pointId: PT, intentId: "wd-size-1",
      lines: [{ productId: "p5", variantId: "v-dorado", variantSizeId: "s6", qty: 2 }],
    });
    expect(res.data).toMatchObject({ withdrawn: true, units: 2 });
    const anillo = (await getDoc(doc(holder.db, "products/p5"))).data()!;
    const dorado = anillo.variants[0];
    // Sólo s6 recuperó sus piezas…
    expect(dorado.sizes.find((s: { id: string }) => s.id === "s6").quantityOnHand).toBe(5); // 3 + 2
    expect(dorado.sizes.find((s: { id: string }) => s.id === "s5").quantityOnHand).toBe(2);
    // …y el consumo cayó en la entrada de SU talla.
    const e6 = (await getDoc(doc(holder.db, "pointEntries/pe_sur-size-1_0"))).data()!;
    expect(e6.consumedQty).toBe(2);
    const e5 = (await getDoc(doc(holder.db, "pointEntries/pe_sur-size-1_1"))).data()!;
    expect(e5.consumedQty).toBe(0);
  });

  it("#461 retirar una talla eliminada tras el surtido se detiene explicando, sin mover nada", async () => {
    // Realista: el surtido se lleva TODO el estante de la talla 5 (queda en
    // 0), así que Fer puede quitar esa talla de la ficha; el punto aún tiene
    // sus piezas y el retiro ya no tiene a dónde regresar.
    await callStock(operator.app, "stockPointFromWarehouse", {
      storeId: "pt-store", pointId: PT, intentId: "sur-size-7", physicalDate: "2026-11-22",
      lines: [{ productId: "p5", variantId: "v-dorado", variantSizeId: "s5", qty: 2, markedPriceCents: 50000 }],
    });
    await env.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      const snap = doc(fs, "products/p5");
      const current = (await getDoc(snap)).data()!;
      current.variants[0].sizes = current.variants[0].sizes.filter((s: { id: string }) => s.id !== "s5");
      await setDoc(snap, current);
    });
    await expect(callStock(operator.app, "withdrawFromPoint", {
      storeId: "pt-store", pointId: PT, intentId: "wd-size-2",
      lines: [{ productId: "p5", variantId: "v-dorado", variantSizeId: "s5", qty: 1 }],
    })).rejects.toThrow(/talla/i);
    const anillo = (await getDoc(doc(holder.db, "products/p5"))).data()!;
    expect(anillo.variants[0].sizes.find((s: { id: string }) => s.id === "s6").quantityOnHand).toBe(5);
    expect(anillo.variants[0].sizes.find((s: { id: string }) => s.id === "s5")).toBeUndefined();
    const e5 = (await getDoc(doc(holder.db, "pointEntries/pe_sur-size-1_1"))).data()!;
    expect(e5.consumedQty).toBe(0);
    expect((await getDoc(doc(holder.db, "pointOperations/wd_wd-size-2"))).exists()).toBe(false);
  });

  it("#461 retirar sin talla desde un color con tallas devuelve al estante sin talla", async () => {
    const res = await callStock(operator.app, "withdrawFromPoint", {
      storeId: "pt-store", pointId: PT, intentId: "wd-size-3",
      lines: [{ productId: "p6", variantId: "v-oro", qty: 1 }],
    });
    expect(res.data).toMatchObject({ withdrawn: true, units: 1 });
    const areton = (await getDoc(doc(holder.db, "products/p6"))).data()!;
    expect(areton.variants[0].quantityOnHand).toBe(3); // 2 + 1
    expect(areton.variants[0].sizes[0].quantityOnHand).toBe(2); // intacta
  });

  // --- Dictamen de código (25-nov): el patrón de acumulación del bug crítico
  // histórico, cubierto para tallas en surtido y retiro dentro de UNA llamada.
  it("#461 retiro de DOS tallas del mismo color en una llamada devuelve cada estante exacto", async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      await setDoc(doc(fs, "products/p7"), {
        storeId: "pt-store", name: "Aretón Luna", sku: "AL", category: "jewelry", isPublic: true,
        variants: [{
          id: "v-oro2", color: "Oro",
          quantityOnHand: 4, // piezas «sin talla»
          sizes: [
            { id: "t8", size: "8", sku: "AL-O-8", quantityOnHand: 3, cost: 120, createdAt: NOW, updatedAt: NOW },
            { id: "t9", size: "9", sku: "AL-O-9", quantityOnHand: 2, cost: 120, createdAt: NOW, updatedAt: NOW },
          ],
          createdAt: NOW, updatedAt: NOW,
        }],
        createdAt: NOW, updatedAt: NOW,
      });
    });
    // Surtido que MEZCLA línea sin talla + tallas del mismo color en UNA llamada.
    const sur = await callStock(operator.app, "stockPointFromWarehouse", {
      storeId: "pt-store", pointId: PT, intentId: "sur-size-8", physicalDate: "2026-11-22",
      lines: [
        { productId: "p7", variantId: "v-oro2", qty: 2, markedPriceCents: 30000 }, // sin talla
        { productId: "p7", variantId: "v-oro2", variantSizeId: "t8", qty: 3, markedPriceCents: 30000 },
        { productId: "p7", variantId: "v-oro2", variantSizeId: "t9", qty: 1, markedPriceCents: 30000 },
      ],
    });
    expect(sur.data).toMatchObject({ stocked: true, units: 6 });
    let areton = (await getDoc(doc(holder.db, "products/p7"))).data()!;
    expect(areton.variants[0].quantityOnHand).toBe(2); // 4 − 2 (sólo el estante sin talla)
    expect(areton.variants[0].sizes.find((s: { id: string }) => s.id === "t8").quantityOnHand).toBe(0); // 3 − 3
    expect(areton.variants[0].sizes.find((s: { id: string }) => s.id === "t9").quantityOnHand).toBe(1); // 2 − 1
    // Retiro de dos tallas del mismo color en UNA llamada.
    const wd = await callStock(operator.app, "withdrawFromPoint", {
      storeId: "pt-store", pointId: PT, intentId: "wd-size-4",
      lines: [
        { productId: "p7", variantId: "v-oro2", variantSizeId: "t8", qty: 1 },
        { productId: "p7", variantId: "v-oro2", variantSizeId: "t9", qty: 1 },
      ],
    });
    expect(wd.data).toMatchObject({ withdrawn: true, units: 2 });
    areton = (await getDoc(doc(holder.db, "products/p7"))).data()!;
    expect(areton.variants[0].sizes.find((s: { id: string }) => s.id === "t8").quantityOnHand).toBe(1); // 0 + 1
    expect(areton.variants[0].sizes.find((s: { id: string }) => s.id === "t9").quantityOnHand).toBe(2); // 1 + 1
    expect(areton.variants[0].quantityOnHand).toBe(2); // sin talla intacto
  });

  it("#461 retiro con líneas duplicadas de la MISMA talla acumula sin deriva", async () => {
    // t8 quedó con entrada 3−1=2 disponibles; 1 + 1 debe caber junto.
    const res = await callStock(operator.app, "withdrawFromPoint", {
      storeId: "pt-store", pointId: PT, intentId: "wd-size-5",
      lines: [
        { productId: "p7", variantId: "v-oro2", variantSizeId: "t8", qty: 1 },
        { productId: "p7", variantId: "v-oro2", variantSizeId: "t8", qty: 1 },
      ],
    });
    expect(res.data).toMatchObject({ withdrawn: true, units: 2 });
    const areton = (await getDoc(doc(holder.db, "products/p7"))).data()!;
    expect(areton.variants[0].sizes.find((s: { id: string }) => s.id === "t8").quantityOnHand).toBe(3); // 1 + 2
    expect(areton.variants[0].sizes.find((s: { id: string }) => s.id === "t9").quantityOnHand).toBe(2); // intacta
  });
});

// #617 — a repeated surtido intent must match store, point AND load.
describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)("#617 la repetición de un surtido comprueba tienda, punto y carga", () => {
  let env3: RulesTestEnvironment;
  let operator: { app: FirebaseApp; uid: string };
  const PT3 = "pt-store__surt17";
  const PT3_OTHER = "pt-store__surt17_other";
  const OTHER_STORE = "pt-store-other";
  const PT3_OTHER_STORE = "pt-store-other__vitrina";

  beforeAll(async () => {
    env3 = await initializeTestEnvironment({
      projectId: "store-os-dev",
      firestore: { rules: readFileSync("firestore.rules", "utf8") },
    });
    operator = await emulatedClientApp(`sur-op-${Date.now()}`);
    await env3.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      await setDoc(doc(fs, "users/tx-user617s"), { role: "member" });
      await setDoc(doc(fs, "adminStores/pt-store"), { ownerUid: "tx-user617s", memberUids: ["tx-user617s", operator.uid] });
      await setDoc(doc(fs, "adminStores/" + OTHER_STORE), { ownerUid: "tx-user617s", memberUids: ["tx-user617s", operator.uid] });
      await setDoc(doc(fs, "points/" + PT3), {
        id: PT3, storeId: "pt-store", name: "Vitrina 617", active: true,
        priceTierId: "t_retail", commissionRate: 0.2, createdAt: NOW, updatedAt: NOW,
      });
      await setDoc(doc(fs, "points/" + PT3_OTHER), {
        id: PT3_OTHER, storeId: "pt-store", name: "Vitrina 617 B", active: true,
        priceTierId: "t_retail", commissionRate: 0.2, createdAt: NOW, updatedAt: NOW,
      });
      await setDoc(doc(fs, "points/" + PT3_OTHER_STORE), {
        id: PT3_OTHER_STORE, storeId: OTHER_STORE, name: "Vitrina ajena", active: true,
        priceTierId: "t_retail", commissionRate: 0.2, createdAt: NOW, updatedAt: NOW,
      });
    });
  });
  afterAll(async () => { await env3?.cleanup(); });

  it("la misma carga en misma tienda y punto responde idempotente; otra carga, otro punto u otra tienda se rechazan sin escribir", async () => {
    const stock = (qty: number, price: number, storeId = "pt-store", pointId = PT3) => callStock(operator.app, "stockPointFromWarehouse", {
      storeId, pointId, intentId: "sur-617", physicalDate: "2026-11-22",
      lines: [{ productId: "p1", qty, markedPriceCents: price }],
    });
    expect((await stock(2, 95000)).data).toMatchObject({ stocked: true });
    expect((await stock(2, 95000)).data).toMatchObject({ stocked: false, alreadyStocked: true });
    await expect(stock(3, 95000)).rejects.toMatchObject({ code: "functions/already-exists" });
    // Misma carga y mismo intento desde OTRO punto de la misma tienda → rechazo, nunca datos ajenos.
    await expect(stock(2, 95000, "pt-store", PT3_OTHER)).rejects.toMatchObject({ code: "functions/already-exists" });
    // Misma carga y mismo intento desde OTRA tienda → rechazo, nunca datos ajenos.
    await expect(stock(2, 95000, OTHER_STORE, PT3_OTHER_STORE)).rejects.toMatchObject({ code: "functions/already-exists" });
    // Nada de la carga distinta ni de los reintentos ajenos llegó a escribirse.
    await env3.withSecurityRulesDisabled(async (ctx) => {
      const entries = await ctx.firestore().collection("pointEntries").where("pointId", "==", PT3).get();
      expect(entries.size).toBe(1);
      expect(entries.docs[0].get("quantity")).toBe(2);
      const otherEntries = await ctx.firestore().collection("pointEntries").where("pointId", "==", PT3_OTHER).get();
      expect(otherEntries.size).toBe(0);
      const foreignEntries = await ctx.firestore().collection("pointEntries").where("pointId", "==", PT3_OTHER_STORE).get();
      expect(foreignEntries.size).toBe(0);
    });
  });

  it("#617 r2 — la repetición de un RETIRO comprueba tienda, punto y carga (repro Testing: qty distinta bendecida)", async () => {
    const withdraw = (qty: number, storeId = "pt-store", pointId = PT3) => callStock(operator.app, "withdrawFromPoint", {
      storeId, pointId, intentId: "ret-617",
      lines: [{ productId: "p1", qty }],
    });
    // Retiro inicial de 1 pieza (la carga surtida arriba deja 2 en el punto).
    expect((await withdraw(1)).data).toMatchObject({ withdrawn: true, units: 1 });
    // Reintento FIEL de la misma carga: idempotente.
    expect((await withdraw(1)).data).toMatchObject({ withdrawn: false, alreadyWithdrawn: true, units: 1 });
    // repro del revisor: MISMO intento con cantidad DISTINTA (2) se bendecía
    // como «ya retirado»; debe rechazarse sin exponer ni escribir nada.
    await expect(withdraw(2)).rejects.toMatchObject({ code: "functions/already-exists" });
    // Desde OTRO punto de la tienda y desde OTRA tienda: rechazo, nunca datos ajenos.
    await expect(withdraw(1, "pt-store", PT3_OTHER)).rejects.toMatchObject({ code: "functions/already-exists" });
    await expect(withdraw(1, OTHER_STORE, PT3_OTHER_STORE)).rejects.toMatchObject({ code: "functions/already-exists" });
    // El almacén sólo recibió las 2 piezas del retiro real; las cargas
    // rechazadas no movieron nada.
    await env3.withSecurityRulesDisabled(async (ctx) => {
      const product = await ctx.firestore().collection("products").doc("p1").get();
      // El surtido de la prueba anterior sacó 2 del almacén y el retiro real
      // devolvió 1: el reintento infiel y los ajenos no devolvieron nada más.
      const entries = await ctx.firestore().collection("pointEntries").where("pointId", "==", PT3).get();
      const consumed = entries.docs.reduce((sum, entry) => sum + (entry.get("consumedQty") ?? 0), 0);
      expect(consumed).toBe(1);
      expect(product.get("quantityOnHand")).toBe(5); // 6 − 2 surtidas + 1 devuelta
    });
  });
});
