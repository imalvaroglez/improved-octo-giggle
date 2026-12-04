// #524 — manual stock movements end-to-end against the REAL rules + auth +
// functions emulators: Surtir moves available warehouse pieces to the point
// (with the operator-confirmed label price and known cost as evidence);
// Retirar returns sellable pieces to their exact variant (FIFO over entries).
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { initializeTestEnvironment, type RulesTestEnvironment } from "@firebase/rules-unit-testing";
import { connectFirestoreEmulator, doc, getDoc, setDoc, type Firestore } from "firebase/firestore";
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
      expectedAllocations: [{ entryId: "pe-prev", quantity: 2 }],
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
      expectedAllocations: [{ entryId: "pe_sur-1_1", quantity: 1 }],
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
      expectedAllocations: [
        { entryId: "pe_sur-multi_0", quantity: 1 },
        { entryId: "pe_sur-multi_1", quantity: 1 },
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
      expectedAllocations: [{ entryId: "pe_sur-conv_0", quantity: 3 }],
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
      expectedAllocations: [
        { entryId: "pe-prev", quantity: 1 },
        { entryId: "pe_sur-conv_0", quantity: 1 },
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
      expectedAllocations: [{ entryId: "pe-m2", quantity: 5 }],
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
    })).rejects.toMatchObject({ code: "functions/permission-denied" });
    await expect(callStock(outsider.app, "withdrawFromPoint", {
      storeId: "pt-store", pointId: PT, intentId: "ret-x",
      lines: [{ productId: "p1", qty: 1 }],
      expectedAllocations: [{ entryId: "pe-prev", quantity: 1 }],
    })).rejects.toMatchObject({ code: "functions/permission-denied" });
  });

  // #605 (H2): 250 productos + 250 entradas + la operación = 501 escrituras;
  // Firestore aborta transacciones de más de 500. El callable lo rehúsa en
  // español ANTES de escribir nada — la selección se completa en partes.
  it("#605: un retiro de 250 variedades de una pieza se rehúsa antes de escribir nada", async () => {
    const MEGA = "pt-store__mega";
    const lines: Array<{ productId: string; qty: number }> = [];
    const expectedAllocations: Array<{ entryId: string; quantity: number }> = [];
    await env.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      await setDoc(doc(fs, "points/" + MEGA), {
        id: MEGA, storeId: "pt-store", name: "Mega", active: true,
        priceTierId: "t_retail", commissionRate: 0.2, createdAt: NOW, updatedAt: NOW,
      });
      for (let i = 0; i < 250; i++) {
        const productId = `mega-p${i}`;
        const entryId = `mega-pe${i}`;
        lines.push({ productId, qty: 1 });
        expectedAllocations.push({ entryId, quantity: 1 });
        await fs.collection("products").doc(productId).set({
          storeId: "pt-store", name: `Pieza ${i}`, sku: `MEGA${i}`, category: "other", isPublic: true,
          quantityOnHand: 0, createdAt: NOW, updatedAt: NOW,
        });
        await fs.collection("pointEntries").doc(entryId).set({
          id: entryId, storeId: "pt-store", pointId: MEGA, productId, productName: `Pieza ${i}`,
          entryDate: "2026-11-01", quantity: 1, consumedQty: 0, markedPriceCents: 5000,
          unitCostCents: 2000, createdAt: NOW, updatedAt: NOW,
        });
      }
    });
    await expect(callStock(operator.app, "withdrawFromPoint", {
      storeId: "pt-store", pointId: MEGA, intentId: "wd-mega-1", lines, expectedAllocations,
    })).rejects.toMatchObject({ code: "functions/invalid-argument" });
    await env.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      const ops = await fs.collection("pointOperations").where("pointId", "==", MEGA).get();
      expect(ops.size).toBe(0);
      const entry = await fs.collection("pointEntries").doc("mega-pe0").get();
      expect(entry.get("consumedQty") ?? 0).toBe(0);
      const product = await fs.collection("products").doc("mega-p0").get();
      expect(product.get("quantityOnHand") ?? 0).toBe(0);
    });
  });

  it("#605: un surtido que excede el presupuesto rechaza antes de mover el almacén", async () => {
    const MEGA = "pt-store__mega-stock";
    const lines: Array<{ productId: string; qty: number; markedPriceCents: number }> = [];
    await env.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      await setDoc(doc(fs, "points/" + MEGA), {
        id: MEGA, storeId: "pt-store", name: "Mega surtido", active: true,
        priceTierId: "t_retail", commissionRate: 0.2, createdAt: NOW, updatedAt: NOW,
      });
      for (let i = 0; i < 250; i++) {
        const productId = `mega-stock-p${i}`;
        lines.push({ productId, qty: 1, markedPriceCents: 5000 });
        await fs.collection("products").doc(productId).set({
          storeId: "pt-store", name: `Pieza ${i}`, sku: `STOCK${i}`, category: "other", isPublic: true,
          quantityOnHand: 1, createdAt: NOW, updatedAt: NOW,
        });
      }
    });
    await expect(callStock(operator.app, "stockPointFromWarehouse", {
      storeId: "pt-store", pointId: MEGA, intentId: "sur-mega", physicalDate: "2026-11-22", lines,
    })).rejects.toMatchObject({ code: "functions/invalid-argument" });
    await env.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      expect((await fs.collection("pointEntries").where("pointId", "==", MEGA).get()).size).toBe(0);
      expect((await fs.collection("pointOperations").doc("surt_sur-mega").get()).exists).toBe(false);
      expect((await fs.collection("products").doc("mega-stock-p0").get()).get("quantityOnHand")).toBe(1);
    });
  });
});

// #598 — the server half of «retirar desde el inventario»: the selection
// travels as the FIFO allocations the operator reviewed, and the callable
// revalidates them against the fresh entries INSIDE the transaction. Own store
// and point, so nothing here depends on the order of the suite above.
describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)("#598 revalidación del retiro (withdrawFromPoint)", () => {
  let env2: RulesTestEnvironment;
  let reader: Firestore;
  let operator: { app: FirebaseApp; uid: string };
  let concurrentOperator: { app: FirebaseApp; uid: string };
  const STORE = "rw-store";
  const RW = "rw-store__mostrador";
  const LOTS = ["pe-rw-a", "pe-rw-b"];
  const consumed = async () =>
    Promise.all(LOTS.map((id) => getDoc(doc(reader, `pointEntries/${id}`)).then((snap) => snap.data()!.consumedQty)));
  const onHand = async () => (await getDoc(doc(reader, "products/rw-p1"))).data()!.quantityOnHand;
  const retiroDoc = async (id: string) => getDoc(doc(reader, `pointOperations/${id}`)).then((snap) => snap.data());
  const withdraw = (data: Record<string, unknown>) =>
    callStock(operator.app, "withdrawFromPoint", { storeId: STORE, pointId: RW, ...data });
  const resData = (res: { data: unknown }) => res.data as Record<string, unknown>;

  beforeAll(async () => {
    env2 = await initializeTestEnvironment({
      projectId: "store-os-dev",
      firestore: { rules: readFileSync("firestore.rules", "utf8") },
    });
    operator = await emulatedClientApp(`rw-op-${Date.now()}`);
    concurrentOperator = await emulatedClientApp(`rw-op-concurrent-${Date.now()}`);
    // The test environment's client carries its own Firestore types.
    reader = env2.authenticatedContext("rw-user").firestore() as unknown as Firestore;
    await env2.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      await setDoc(doc(fs, "users/rw-user"), { role: "member" });
      await setDoc(doc(fs, `adminStores/${STORE}`), { ownerUid: "rw-user", memberUids: ["rw-user", operator.uid, concurrentOperator.uid] });
      await setDoc(doc(fs, `points/${RW}`), {
        id: RW, storeId: STORE, name: "Mostrador", active: true,
        priceTierId: "t_retail", commissionRate: 0.2, createdAt: NOW, updatedAt: NOW,
      });
      await setDoc(doc(fs, "products/rw-p1"), {
        storeId: STORE, name: "Perfume", sku: "RW1", category: "perfume", isPublic: true,
        cost: 400, prices: { t_retail: 950 }, quantityOnHand: 10, createdAt: NOW, updatedAt: NOW,
      });
      // Two deliveries of the same design: FIFO takes the oldest first.
      await setDoc(doc(fs, "pointEntries/pe-rw-a"), {
        id: "pe-rw-a", storeId: STORE, pointId: RW, productId: "rw-p1", productName: "Perfume",
        entryDate: "2026-11-01", quantity: 4, consumedQty: 0, markedPriceCents: 9500, unitCostCents: 40000, createdAt: NOW, updatedAt: NOW,
      });
      await setDoc(doc(fs, "pointEntries/pe-rw-b"), {
        id: "pe-rw-b", storeId: STORE, pointId: RW, productId: "rw-p1", productName: "Perfume",
        entryDate: "2026-11-05", quantity: 4, consumedQty: 0, markedPriceCents: 9500, unitCostCents: 40000, createdAt: NOW, updatedAt: NOW,
      });
    });
  });
  afterAll(async () => {
    await env2?.cleanup();
  });

  it("vista previa que coincide: retira de la entrega revisada y devuelve al almacén una sola vez", async () => {
    const res = await withdraw({
      intentId: "rw-ok", lines: [{ productId: "rw-p1", qty: 3 }], expectedAllocations: [{ entryId: "pe-rw-a", quantity: 3 }],
    });
    expect(resData(res)).toMatchObject({ withdrawn: true, units: 3 });
    expect(await consumed()).toEqual([3, 0]);
    expect(await onHand()).toBe(13);
    expect((await retiroDoc("reti_rw-ok"))!.entryAllocations).toEqual([{ entryId: "pe-rw-a", quantity: 3 }]);
  });

  it("vista previa repetida tras un cambio de inventario: rechaza sin mover piezas ni almacén", async () => {
    // One piece is left of the first delivery: taking 2 now uses one of each.
    await expect(withdraw({
      intentId: "rw-stale", lines: [{ productId: "rw-p1", qty: 2 }], expectedAllocations: [{ entryId: "pe-rw-a", quantity: 2 }],
    })).rejects.toThrow(/Cambiaron las entradas del retiro/);
    expect(await retiroDoc("reti_rw-stale")).toBeUndefined();
    expect(await consumed()).toEqual([3, 0]);
    expect(await onHand()).toBe(13);
  });

  it("asignaciones esperadas mal formadas: rechazo de argumentos y sin cambios", async () => {
    const malformed = [[{}], [null], [5], ["x"], {}, [[{ entryId: "pe-rw-a" }]], [{ quantity: 1 }], [{ entryId: "pe-rw-a", quantity: 0 }]];
    for (const [index, expected] of malformed.entries()) {
      await expect(withdraw({ intentId: `rw-bad-${index}`, lines: [{ productId: "rw-p1", qty: 1 }], expectedAllocations: expected }))
        .rejects.toThrow(/Revisa las piezas seleccionadas/);
      expect(await retiroDoc(`reti_rw-bad-${index}`)).toBeUndefined();
    }
    expect(await consumed()).toEqual([3, 0]);
    expect(await onHand()).toBe(13);
  });

  it("vista previa con las mismas entradas pero otras cantidades se rechaza: la cantidad revisada manda", async () => {
    // Retirar 4 hoy toma 1 de la primera entrega y 3 de la segunda; la operadora revisó 2 y 2.
    await expect(withdraw({
      intentId: "rw-qty", lines: [{ productId: "rw-p1", qty: 4 }], expectedAllocations: [{ entryId: "pe-rw-a", quantity: 2 }, { entryId: "pe-rw-b", quantity: 2 }],
    })).rejects.toThrow(/Cambiaron las entradas del retiro/);
    expect(await retiroDoc("reti_rw-qty")).toBeUndefined();
    expect(await consumed()).toEqual([3, 0]);
    expect(await onHand()).toBe(13);
  });

  it("una vista previa que repite una entrada y omite otra se rechaza", async () => {
    await expect(withdraw({
      intentId: "rw-dup", lines: [{ productId: "rw-p1", qty: 4 }], expectedAllocations: [{ entryId: "pe-rw-a", quantity: 1 }, { entryId: "pe-rw-a", quantity: 1 }],
    })).rejects.toThrow(/una sola vez/);
    expect(await retiroDoc("reti_rw-dup")).toBeUndefined();
    expect(await consumed()).toEqual([3, 0]);
    expect(await onHand()).toBe(13);
  });

  it("el reintento con la misma intención responde ya aplicado sin volver a tocar el almacén", async () => {
    const res = await withdraw({
      intentId: "rw-ok", lines: [{ productId: "rw-p1", qty: 3 }], expectedAllocations: [{ entryId: "pe-rw-a", quantity: 3 }],
    });
    expect(resData(res)).toMatchObject({ withdrawn: false, alreadyWithdrawn: true, units: 3 });
    expect(await consumed()).toEqual([3, 0]);
    expect(await onHand()).toBe(13);
  });

  it("si otra sesión agota la entrega revisada, omitir asignaciones no retira de la siguiente", async () => {
    await env2.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      await setDoc(doc(fs, "products/rw-p2"), {
        storeId: STORE, name: "Anillo", sku: "RW2", category: "joyería", isPublic: true,
        cost: 400, prices: { t_retail: 100 }, quantityOnHand: 10, createdAt: NOW, updatedAt: NOW,
      });
      for (const [id, entryDate] of [["pe-rw-c", "2026-11-01"], ["pe-rw-d", "2026-11-05"]]) {
        await setDoc(doc(fs, `pointEntries/${id}`), {
          id, storeId: STORE, pointId: RW, productId: "rw-p2", productName: "Anillo", entryDate,
          quantity: 2, consumedQty: 0, markedPriceCents: 10000, unitCostCents: 40000, createdAt: NOW, updatedAt: NOW,
        });
      }
    });
    await callStock(concurrentOperator.app, "withdrawFromPoint", {
      storeId: STORE, pointId: RW, intentId: "rw-concurrent-a", lines: [{ productId: "rw-p2", qty: 2 }],
      expectedAllocations: [{ entryId: "pe-rw-c", quantity: 2 }],
    });

    await expect(withdraw({ intentId: "rw-omitted", lines: [{ productId: "rw-p2", qty: 2 }] }))
      .rejects.toThrow(/asignaciones|piezas seleccionadas|revisa/i);
    expect(await getDoc(doc(reader, "pointEntries/pe-rw-c")).then((snap) => snap.data()!.consumedQty)).toBe(2);
    expect(await getDoc(doc(reader, "pointEntries/pe-rw-d")).then((snap) => snap.data()!.consumedQty)).toBe(0);
    expect((await getDoc(doc(reader, "products/rw-p2"))).data()!.quantityOnHand).toBe(12);
    expect(await retiroDoc("reti_rw-omitted")).toBeUndefined();
  });

  it("una intención de retiro existente rechaza cantidades distintas", async () => {
    await env2.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      await setDoc(doc(fs, "products/rw-p3"), {
        storeId: STORE, name: "Pulsera", sku: "RW3", category: "joyería", isPublic: true,
        cost: 400, prices: { t_retail: 100 }, quantityOnHand: 10, createdAt: NOW, updatedAt: NOW,
      });
      await setDoc(doc(fs, "pointEntries/pe-rw-e"), {
        id: "pe-rw-e", storeId: STORE, pointId: RW, productId: "rw-p3", productName: "Pulsera", entryDate: "2026-11-01",
        quantity: 4, consumedQty: 0, markedPriceCents: 10000, unitCostCents: 40000, createdAt: NOW, updatedAt: NOW,
      });
    });
    const request = (qty: number) => ({
      intentId: "rw-payload", lines: [{ productId: "rw-p3", qty }],
      expectedAllocations: [{ entryId: "pe-rw-e", quantity: qty }],
    });
    await withdraw(request(1));
    await expect(withdraw(request(2))).resolves.toMatchObject({
      data: { withdrawn: false, alreadyWithdrawn: false, intentMismatch: true, existingOperation: { id: "reti_rw-payload", units: 1 } },
    });
    expect(await getDoc(doc(reader, "pointEntries/pe-rw-e")).then((snap) => snap.data()!.consumedQty)).toBe(1);
    expect((await getDoc(doc(reader, "products/rw-p3"))).data()!.quantityOnHand).toBe(11);
    expect((await retiroDoc("reti_rw-payload"))!.lines).toEqual(request(1).lines);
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
      // This describe owns an isolated emulator environment: seed the source
      // product rather than relying on #524's separate RulesTestEnvironment.
      await setDoc(doc(fs, "products/p1"), {
        storeId: "pt-store", name: "Perfume", sku: "P1", category: "perfume", isPublic: true,
        cost: 400, prices: { t_retail: 950 }, quantityOnHand: 6, createdAt: NOW, updatedAt: NOW,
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
      expectedAllocations: [{ entryId: "pe_sur-617_0", quantity: qty }],
    });
    // Retiro inicial de 1 pieza (la carga surtida arriba deja 2 en el punto).
    expect((await withdraw(1)).data).toMatchObject({ withdrawn: true, units: 1 });
    // Reintento FIEL de la misma carga: idempotente.
    expect((await withdraw(1)).data).toMatchObject({ withdrawn: false, alreadyWithdrawn: true, units: 1 });
    // repro del revisor: MISMO intento con cantidad DISTINTA (2) se bendecía
    // como «ya retirado»; debe rechazarse sin exponer ni escribir nada.
    await expect(withdraw(2)).resolves.toMatchObject({
      data: { withdrawn: false, alreadyWithdrawn: false, intentMismatch: true, existingOperation: { units: 1 } },
    });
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
