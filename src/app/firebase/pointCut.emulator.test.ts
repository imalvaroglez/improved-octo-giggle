// #524 — cortes/cobros/anulación end-to-end against the REAL rules + auth +
// functions emulators. The rules deny every client write to pointEntries/
// pointOperations, so these suites drive the trusted callables exactly as
// production would. The happy path is the issue's own worked example.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { initializeTestEnvironment, type RulesTestEnvironment } from "@firebase/rules-unit-testing";
import { connectFirestoreEmulator, deleteDoc, doc, getDoc, setDoc, type Firestore } from "firebase/firestore";
import { initializeFirestore } from "firebase/firestore";
import { initializeApp, type FirebaseApp } from "firebase/app";
import { connectAuthEmulator, createUserWithEmailAndPassword, getAuth } from "firebase/auth";
import { connectFunctionsEmulator, getFunctions, httpsCallable } from "firebase/functions";
import { readFileSync } from "node:fs";
import { planCortePort } from "../../../functions/src/pointCutMath.mjs";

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

const NOW = "2026-11-21T12:00:00.000Z";
const PT = "pt-store__mostrador";

async function callCut(app: FirebaseApp, name: string, data: Record<string, unknown>) {
  const fns = getFunctions(app, "us-east1");
  const [fnHost, fnPort] = (process.env.FUNCTIONS_EMULATOR_HOST ?? "127.0.0.1:5001").split(":");
  connectFunctionsEmulator(fns, fnHost, Number(fnPort));
  return httpsCallable(fns, name)(data);
}

async function callCutLegacy(app: FirebaseApp, name: string, data: Record<string, unknown>) {
  if (name !== "registerPointCut" && name !== "withdrawFromPoint") return callCut(app, name, data);

  let entries: Array<{
    id: string; entryDate: string; createdAt?: string; productId: string; variantId?: string;
    quantity: number; consumedQty: number; markedPriceCents: number; unitCostCents?: number;
  } & Record<string, any>> = [];
  let savedOperation: Record<string, any> | undefined;
  await env.withSecurityRulesDisabled(async (ctx) => {
    const firestore = ctx.firestore();
    const snapshot = await firestore.collection("pointEntries").where("pointId", "==", data.pointId).get();
    entries = snapshot.docs.map((entry) => ({ id: entry.id, ...entry.data() })) as typeof entries;
    const prefix = name === "registerPointCut" ? "corte_" : "reti_";
    const saved = await firestore.collection("pointOperations").doc(`${prefix}${data.intentId}`).get();
    if (saved.exists) savedOperation = saved.data();
  });

  if (name === "registerPointCut") {
    const plan = planCortePort(
      entries,
      Array.isArray(data.lines) ? data.lines : [],
      Array.isArray(data.writeOffs) ? data.writeOffs : [],
      typeof data.commissionRate === "number" ? data.commissionRate : 0,
      typeof data.effectiveDate === "string" ? data.effectiveDate : undefined,
    );
    return callCut(app, name, {
      ...data,
      expectedSaleAllocations: data.expectedSaleAllocations ?? savedOperation?.saleAllocations ?? plan.saleAllocations,
      expectedWriteOffAllocations: data.expectedWriteOffAllocations ?? savedOperation?.writeOffAllocations ?? plan.writeOffAllocations,
    });
  }

  const state = new Map(entries.map((entry) => [entry.id, Math.max(0, entry.quantity - entry.consumedQty)]));
  const allocations: Array<{ entryId: string; quantity: number }> = [];
  const lines = Array.isArray(data.lines) ? data.lines as Array<Record<string, any>> : [];
  for (const line of lines) {
    let need = line.qty;
    for (const entry of [...entries].sort((a, b) => `${a.entryDate}|${a.createdAt ?? ""}|${a.id}`.localeCompare(`${b.entryDate}|${b.createdAt ?? ""}|${b.id}`))) {
      if (need <= 0) break;
      if (entry.productId !== line.productId || (entry.variantId ?? "") !== (line.variantId ?? "")) continue;
      const take = Math.min(state.get(entry.id) ?? 0, need);
      if (take <= 0) continue;
      state.set(entry.id, state.get(entry.id)! - take);
      allocations.push({ entryId: entry.id, quantity: take });
      need -= take;
    }
  }
  return callCut(app, name, {
    ...data,
    expectedAllocations: data.expectedAllocations ?? savedOperation?.entryAllocations ?? allocations,
  });
}

function resData(res: { data: unknown }) {
  return res.data as Record<string, unknown>;
}

describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)("#524 cortes, cobro y anulación (callables)", () => {
  let operator: { app: FirebaseApp; uid: string };
  let outsider: { app: FirebaseApp; uid: string };

  beforeAll(async () => {
    env = await initializeTestEnvironment({
      projectId: "store-os-dev",
      firestore: { rules: readFileSync("firestore.rules", "utf8") },
    });
    operator = await emulatedClientApp(`cut-op-${Date.now()}`);
    outsider = await emulatedClientApp(`cut-out-${Date.now()}`);
    await env.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      await setDoc(doc(fs, "users/tx-user"), { role: "member" });
      await setDoc(doc(fs, "adminStores/pt-store"), { ownerUid: "tx-user", memberUids: ["tx-user", operator.uid] });
      await setDoc(doc(fs, "products/p1"), { id: "p1", storeId: "pt-store", name: "Reloj", variants: [], quantityOnHand: 0 });
      await setDoc(doc(fs, "points/" + PT), {
        id: PT, storeId: "pt-store", name: "Mostrador centro", active: true,
        priceTierId: "t_retail", commissionRate: 0.2, createdAt: NOW, updatedAt: NOW,
      });
      // The issue's example: 10 pieces at $100 (cost $50), single entry.
      await setDoc(doc(fs, "pointEntries/pe-cut-1"), {
        id: "pe-cut-1", storeId: "pt-store", pointId: PT, productId: "p1",
        productName: "Reloj", entryDate: "2026-11-01", quantity: 10, consumedQty: 0,
        markedPriceCents: 10000, unitCostCents: 5000, createdAt: NOW, updatedAt: NOW,
      });
    });
    holder.db = env.authenticatedContext("tx-user").firestore();
  });
  afterAll(async () => {
    await env?.cleanup();
  });

  it("el ejemplo de la issue: vender 5 de 10 y perder 1 con comisión 20%", async () => {
    const res = await callCutLegacy(operator.app, "registerPointCut", {
      storeId: "pt-store", pointId: PT, intentId: "cut-1", effectiveDate: "2026-11-21",
      commissionRate: 0.2,
      lines: [{ productId: "p1", markedPriceCents: 10000, soldQty: 5 }],
      writeOffs: [{ productId: "p1", markedPriceCents: 10000, qty: 1, reason: "Pieza perdida en mostrador" }],
    });
    expect(res.data).toMatchObject({
      registered: true,
      corteId: "corte_cut-1",
      totals: {
        grossSaleCents: 50000, commissionCents: 10000, netCents: 40000,
        soldCostCents: 25000, writeOffCostCents: 5000, resultCents: 10000,
        remainingUnits: 4, pendingCostUnits: 0, writeOffPendingUnits: 0,
      },
    });
    const entry = (await getDoc(doc(holder.db, "pointEntries/pe-cut-1"))).data()!;
    expect(entry.consumedQty).toBe(6); // 5 vendidas + 1 baja sobre la misma entrada
    const op = (await getDoc(doc(holder.db, "pointOperations/corte_cut-1"))).data()!;
    expect(op).toMatchObject({ kind: "corte", status: "pendiente_de_cobro", effectiveDate: "2026-11-21", commissionRate: 0.2 });
    expect(op.confirmedBy).toBe(operator.uid);
  });

  it("reintentar el MISMO intento no duplica consumos ni evidencia", async () => {
    const res = await callCutLegacy(operator.app, "registerPointCut", {
      storeId: "pt-store", pointId: PT, intentId: "cut-1", effectiveDate: "2026-11-21",
      commissionRate: 0.2,
      lines: [{ productId: "p1", markedPriceCents: 10000, soldQty: 5 }],
      writeOffs: [{ productId: "p1", markedPriceCents: 10000, qty: 1, reason: "Pieza perdida en mostrador" }],
    });
    expect(res.data).toMatchObject({ registered: false, alreadyRegistered: true });
    const entry = (await getDoc(doc(holder.db, "pointEntries/pe-cut-1"))).data()!;
    expect(entry.consumedQty).toBe(6);
  });

  it("stock insuficiente se rechaza con la línea y no consume nada", async () => {
    await expect(callCutLegacy(operator.app, "registerPointCut", {
      storeId: "pt-store", pointId: PT, intentId: "cut-2", effectiveDate: "2026-11-21",
      commissionRate: 0.2,
      lines: [{ productId: "p1", markedPriceCents: 10000, soldQty: 5 }],
    })).rejects.toThrow(/faltan/i);
    const entry = (await getDoc(doc(holder.db, "pointEntries/pe-cut-1"))).data()!;
    expect(entry.consumedQty).toBe(6); // sin cambios
    expect((await getDoc(doc(holder.db, "pointOperations/corte_cut-2"))).exists()).toBe(false);
  });

  it("cobro: importe completo propuesto, fecha real y medio; el corte queda cobrado e idempotente", async () => {
    const res = await callCutLegacy(operator.app, "registerPointCutPayment", {
      storeId: "pt-store", pointId: PT, corteId: "corte_cut-1", intentId: "pay-1",
      method: "cash", date: "2026-12-03",
    });
    expect(res.data).toMatchObject({ registered: true, amountCents: 40000, date: "2026-12-03", method: "cash" });
    const cobro = (await getDoc(doc(holder.db, "pointOperations/cobro_pay-1"))).data()!;
    expect(cobro).toMatchObject({ kind: "cobro", corteId: "corte_cut-1", amountCents: 40000 });
    const corte = (await getDoc(doc(holder.db, "pointOperations/corte_cut-1"))).data()!;
    expect(corte.status).toBe("cobrado");

    const retry = await callCutLegacy(operator.app, "registerPointCutPayment", {
      storeId: "pt-store", pointId: PT, corteId: "corte_cut-1", intentId: "pay-1",
      method: "cash", date: "2026-12-03",
    });
    expect(retry.data).toMatchObject({ registered: false, alreadyRegistered: true });
    await expect(callCutLegacy(operator.app, "registerPointCutPayment", {
      storeId: "pt-store", pointId: PT, corteId: "corte_cut-1", intentId: "pay-2",
      method: "transfer", date: "2026-12-04",
    })).rejects.toThrow(/ya tiene su cobro/i);
  });

  it.each([
    ["registerPointCut", { intentId: "cut-1", effectiveDate: "2026-11-21", commissionRate: 0.2,
      lines: [{ productId: "p1", markedPriceCents: 10000, soldQty: 1 }] }],
    ["registerPointCutPayment", { intentId: "pay-1", corteId: "corte_cut-1", method: "cash", date: "2026-12-03" }],
  ])("%s acota los reintentos a la tienda y al punto originales", async (operation, fields) => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      await setDoc(doc(fs, "adminStores/pt-other"), { ownerUid: outsider.uid, memberUids: [outsider.uid] });
      await setDoc(doc(fs, "points/pt-other__mostrador"), {
        id: "pt-other__mostrador", storeId: "pt-other", name: "Otro punto", active: true,
      });
    });
    await expect(callCutLegacy(outsider.app, operation, {
      ...fields, storeId: "pt-other", pointId: "pt-other__mostrador",
    })).rejects.toMatchObject({ code: "functions/already-exists" });
  });

  it("anular un corte YA COBRADO se rechaza", async () => {
    await expect(callCutLegacy(operator.app, "annulPointCut", {
      storeId: "pt-store", pointId: PT, corteId: "corte_cut-1", intentId: "annul-1", motive: "Error de captura",
    })).rejects.toThrow(/cobrado no se puede anular/i);
  });

  it("anulación del último corte sin cobrar repone las MISMAS entradas", async () => {
    // Un corte fresco sobre lo restante (4 piezas): vender 2.
    const cut = await callCutLegacy(operator.app, "registerPointCut", {
      storeId: "pt-store", pointId: PT, intentId: "cut-3", effectiveDate: "2026-11-25",
      commissionRate: 0.2,
      lines: [{ productId: "p1", markedPriceCents: 10000, soldQty: 2 }],
    });
    expect(cut.data).toMatchObject({ registered: true });
    let entry = (await getDoc(doc(holder.db, "pointEntries/pe-cut-1"))).data()!;
    expect(entry.consumedQty).toBe(8); // 6 + 2

    const annul = await callCutLegacy(operator.app, "annulPointCut", {
      storeId: "pt-store", pointId: PT, corteId: "corte_cut-3", intentId: "annul-2", motive: "Se capturó dos veces",
    });
    expect(annul.data).toMatchObject({ registered: true });
    entry = (await getDoc(doc(holder.db, "pointEntries/pe-cut-1"))).data()!;
    expect(entry.consumedQty).toBe(6); // repuestas exactas
    const corte = (await getDoc(doc(holder.db, "pointOperations/corte_cut-3"))).data()!;
    expect(corte.status).toBe("anulado");
    const anul = (await getDoc(doc(holder.db, "pointOperations/anul_annul-2"))).data()!;
    expect(anul).toMatchObject({ kind: "anulacion", corteId: "corte_cut-3", motive: "Se capturó dos veces" });

    // Anular de nuevo (o con movimiento posterior) se rechaza.
    await expect(callCutLegacy(operator.app, "annulPointCut", {
      storeId: "pt-store", pointId: PT, corteId: "corte_cut-3", intentId: "annul-3", motive: "Otra vez",
    })).rejects.toThrow(/anulado/i);
  });

  it("un corte neto CERO queda «sin cobro» (no exige viaje de cobranza)", async () => {
    const res = await callCutLegacy(operator.app, "registerPointCut", {
      storeId: "pt-store", pointId: PT, intentId: "cut-zero", effectiveDate: "2026-11-26",
      commissionRate: 1, // comisión del 100% sólo para forzar neto cero en prueba
      lines: [{ productId: "p1", markedPriceCents: 10000, soldQty: 1 }],
    });
    expect(res.data).toMatchObject({ registered: true, totals: { netCents: 0 } });
    const op = (await getDoc(doc(holder.db, "pointOperations/corte_cut-zero"))).data()!;
    expect(op.status).toBe("sin_cobro");
  });

  it("rechaza una línea de venta con cantidad cero sin crear operación ni alterar inventario", async () => {
    const consumedBefore = (await getDoc(doc(holder.db, "pointEntries/pe-cut-1"))).data()!.consumedQty;
    await expect(callCut(operator.app, "registerPointCut", {
      storeId: "pt-store", pointId: PT, intentId: "cut-zero-quantity", effectiveDate: "2026-11-26",
      commissionRate: 0.2,
      lines: [{ productId: "p1", markedPriceCents: 10000, soldQty: 0 }],
      expectedSaleAllocations: [], expectedWriteOffAllocations: [],
    })).rejects.toThrow(/mayor a cero/i);

    expect((await getDoc(doc(holder.db, "pointOperations/corte_cut-zero-quantity"))).exists()).toBe(false);
    expect((await getDoc(doc(holder.db, "pointEntries/pe-cut-1"))).data()!.consumedQty).toBe(consumedBefore);
  });

  it("una operadora ajena a la tienda no puede registrar cortes", async () => {
    await expect(callCutLegacy(outsider.app, "registerPointCut", {
      storeId: "pt-store", pointId: PT, intentId: "cut-x", effectiveDate: "2026-11-21",
      commissionRate: 0.2, lines: [{ productId: "p1", markedPriceCents: 10000, soldQty: 1 }],
    })).rejects.toThrow();
  });

  // --- Dictamen QA #524 (22-nov) — Mayor 2: sealed months are enforced by the
  // SERVER, not the UI: an annulment/backdated cut/payment of a closed month
  // is rejected inside the transaction with no partial writes.
  it("un corte de un mes SELLADO no se puede anular: rechazo de servidor sin escrituras (repro QA)", async () => {
    await callCutLegacy(operator.app, "registerPointCut", {
      storeId: "pt-store", pointId: PT, intentId: "cut-sealed", effectiveDate: "2026-11-20",
      commissionRate: 0.2,
      lines: [{ productId: "p1", markedPriceCents: 10000, soldQty: 1 }],
    });
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "closes/close-2026-11"), {
        id: "close-2026-11", storeId: "pt-store", period: "2026-11",
        status: "authorized", createdAt: NOW, updatedAt: NOW,
      });
    });
    await expect(callCutLegacy(operator.app, "annulPointCut", {
      storeId: "pt-store", pointId: PT, corteId: "corte_cut-sealed", intentId: "annul-sealed", motive: "Prueba del guard",
    })).rejects.toThrow(/mes cerrado|sellado|cerrado/i);
    // No partial writes: the corte keeps its status and NO anulación exists.
    const op = (await getDoc(doc(holder.db, "pointOperations/corte_cut-sealed"))).data()!;
    expect(op.status).toBe("pendiente_de_cobro");
    expect((await getDoc(doc(holder.db, "pointOperations/anul_annul-sealed"))).exists()).toBe(false);
  });


  // M1 (dictamen r2): idempotency runs BEFORE the sealed-month guard — a
  // retry of the SAME intent after the month got sealed returns the
  // idempotent result, not a rejection.
  it("M1: reintentar el MISMO corte tras sellarse su mes responde idempotente, no rechazo", async () => {
    // A fresh OPEN month (2026-11 is sealed by the test above).
    await callCutLegacy(operator.app, "registerPointCut", {
      storeId: "pt-store", pointId: PT, intentId: "cut-m1", effectiveDate: "2027-02-10",
      commissionRate: 0.2,
      lines: [{ productId: "p1", markedPriceCents: 10000, soldQty: 1 }],
    });
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "closes/close-m1-2027-02"), {
        id: "close-m1-2027-02", storeId: "pt-store", period: "2027-02",
        status: "authorized", createdAt: NOW, updatedAt: NOW,
      });
    });
    const retry = await callCutLegacy(operator.app, "registerPointCut", {
      storeId: "pt-store", pointId: PT, intentId: "cut-m1", effectiveDate: "2027-02-10",
      commissionRate: 0.2,
      lines: [{ productId: "p1", markedPriceCents: 10000, soldQty: 1 }],
    });
    expect(resData(retry)).toMatchObject({ registered: false, alreadyRegistered: true });
  });

  it("#594: un corte anterior a su entrega no consume la entrada futura", async () => {
    await expect(callCutLegacy(operator.app, "registerPointCut", {
      storeId: "pt-store", pointId: PT, intentId: "cut-future-entry", effectiveDate: "2026-10-15",
      commissionRate: 0,
      lines: [{ productId: "p1", markedPriceCents: 10000, soldQty: 1 }],
    })).rejects.toThrow(/faltan 1/i);
    expect((await getDoc(doc(holder.db, "pointOperations/corte_cut-future-entry"))).exists()).toBe(false);
  });

  it("M1: reintentar el MISMO cobro tras sellarse su mes responde idempotente, no rechazo", async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "pointEntries/pe-m1-oct"), {
        id: "pe-m1-oct", storeId: "pt-store", pointId: PT, productId: "p-oct",
        productName: "Pieza de octubre", entryDate: "2026-10-01", quantity: 1, consumedQty: 0,
        markedPriceCents: 10000, unitCostCents: 5000, createdAt: "2026-10-01T12:00:00.000Z", updatedAt: NOW,
      });
      await setDoc(doc(ctx.firestore(), "products/p-oct"), {
        id: "p-oct", storeId: "pt-store", name: "Pieza de octubre", variants: [], quantityOnHand: 0,
      });
    });
    await callCutLegacy(operator.app, "registerPointCut", {
      storeId: "pt-store", pointId: PT, intentId: "cut-m1b", effectiveDate: "2026-10-15",
      commissionRate: 0,
      lines: [{ productId: "p-oct", markedPriceCents: 10000, soldQty: 1 }],
    });
    // The payment lands while October is still open...
    await callCutLegacy(operator.app, "registerPointCutPayment", {
      storeId: "pt-store", pointId: PT, corteId: "corte_cut-m1b", intentId: "pay-m1b", date: "2026-10-16", method: "cash",
    });
    // ...then October gets authorized — the retry of the SAME intent must
    // answer idempotently, not with the sealed-month rejection.
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "closes/close-m1-2026-10"), {
        id: "close-m1-2026-10", storeId: "pt-store", period: "2026-10",
        status: "authorized", createdAt: NOW, updatedAt: NOW,
      });
    });
    const retry = await callCutLegacy(operator.app, "registerPointCutPayment", {
      storeId: "pt-store", pointId: PT, corteId: "corte_cut-m1b", intentId: "pay-m1b", date: "2026-10-16", method: "cash",
    });
    expect(resData(retry)).toMatchObject({ registered: false });
  });

  // M2 (dictamen r2): positive control — a cut FROM a sealed month collected
  // with a payment date in an OPEN month is accepted (the close fixed the
  // month's money; collecting later is the normal flow).
  it("M2: cobro de un corte de mes sellado con fecha en mes ABIERTO se acepta", async () => {
    const pay = await callCutLegacy(operator.app, "registerPointCutPayment", {
      storeId: "pt-store", pointId: PT, corteId: "corte_cut-sealed", intentId: "pay-sealed-open", date: "2026-12-03", method: "cash",
    });
    expect(resData(pay)).toMatchObject({ registered: true });
    const corte = (await getDoc(doc(holder.db, "pointOperations/corte_cut-sealed"))).data()!;
    expect(corte.status).toBe("cobrado");
  });

  it("registerPointCut con effectiveDate de un mes sellado se rechaza en el servidor", async () => {
    await expect(callCutLegacy(operator.app, "registerPointCut", {
      storeId: "pt-store", pointId: PT, intentId: "cut-backdate", effectiveDate: "2026-11-05",
      commissionRate: 0.2,
      lines: [{ productId: "p1", markedPriceCents: 10000, soldQty: 1 }],
    })).rejects.toThrow(/mes cerrado|sellado|cerrado/i);
    expect((await getDoc(doc(holder.db, "pointOperations/corte_cut-backdate"))).exists()).toBe(false);
  });

  it("registerPointCutPayment con fecha de un mes sellado se rechaza en el servidor", async () => {
    await expect(callCutLegacy(operator.app, "registerPointCutPayment", {
      storeId: "pt-store", pointId: PT, corteId: "corte_cut-sealed", intentId: "pay-sealed",
      date: "2026-11-15", method: "cash",
    })).rejects.toThrow(/mes cerrado|sellado|cerrado/i);
    expect((await getDoc(doc(holder.db, "pointOperations/cobro_pay-sealed"))).exists()).toBe(false);
  });

  // ── #594: cortes históricos ──────────────────────────────────────────────
  // An unpaid cut of an open month can be reduced or annulled even when later
  // cuts or withdrawals exist: its recorded lots are kept and only the excess
  // goes back. Every case lives in its own store so the sealed months above
  // never leak in.
  describe("#594 cortes históricos", () => {
    const PRICE = 10000;
    const COST = 5000;

    async function seedPoint(
      storeId: string,
      entries: Array<{ id: string; entryDate: string; quantity: number }>
    ) {
      const pointId = `${storeId}__mostrador`;
      const productId = `p_${storeId}`;
      await env.withSecurityRulesDisabled(async (ctx) => {
        const fs = ctx.firestore();
        await setDoc(doc(fs, `adminStores/${storeId}`), { ownerUid: "tx-user", memberUids: ["tx-user", operator.uid] });
        await setDoc(doc(fs, `points/${pointId}`), {
          id: pointId, storeId, name: "Mostrador centro", active: true,
          priceTierId: "t_retail", commissionRate: 0.2, createdAt: NOW, updatedAt: NOW,
        });
        // The warehouse side of the product a withdrawal returns pieces to.
        await setDoc(doc(fs, `products/${productId}`), {
          id: productId, storeId, name: "Reloj", category: "other", isPublic: false,
          quantityOnHand: 0, cost: COST / 100, createdAt: NOW, updatedAt: NOW,
        });
        for (const entry of entries) {
          await setDoc(doc(fs, `pointEntries/${entry.id}`), {
            id: entry.id, storeId, pointId, productId, productName: "Reloj", entryDate: entry.entryDate,
            quantity: entry.quantity, consumedQty: 0,
            markedPriceCents: PRICE, unitCostCents: COST, createdAt: NOW, updatedAt: NOW,
          });
        }
      });
      return { storeId, pointId, productId };
    }

    function sell(point: { storeId: string; pointId: string; productId: string }, intentId: string, effectiveDate: string, soldQty: number) {
      return callCutLegacy(operator.app, "registerPointCut", {
        storeId: point.storeId, pointId: point.pointId, intentId, effectiveDate, commissionRate: 0.2,
        lines: [{ productId: point.productId, markedPriceCents: PRICE, soldQty }], writeOffs: [],
      });
    }
    const entryOf = async (id: string) =>
      (await getDoc(doc(holder.db, `pointEntries/${id}`))).data() as { quantity: number; consumedQty: number };
    const opOf = async (id: string) => {
      const snap = await getDoc(doc(holder.db, `pointOperations/${id}`));
      expect(snap.exists(), `pointOperations/${id} must exist`).toBe(true);
      return snap.data()!;
    };
    const opExists = async (id: string) => (await getDoc(doc(holder.db, `pointOperations/${id}`))).exists();
    const leftOf = async (entryId: string) => {
      const entry = await entryOf(entryId);
      return entry.quantity - entry.consumedQty;
    };
    const revisionOf = async (storeId: string, period: string) =>
      (await getDoc(doc(holder.db, `adminStores/${storeId}/pointCloseRevisions/${period}`))).data()?.revision;
    const withAdmin = (path: string, data: Record<string, unknown>) =>
      env.withSecurityRulesDisabled((ctx) => setDoc(doc(ctx.firestore(), path), data, { merge: true }));
    /** Everything the point holds, operations and entries, read with the test's
     * admin SDK, to prove that a refusal wrote nothing. */
    async function pointState(point: { storeId: string; pointId: string }) {
      const state: { operations: Array<Record<string, unknown>>; entries: Array<Record<string, unknown>> } = { operations: [], entries: [] };
      await env.withSecurityRulesDisabled(async (ctx) => {
        const read = async (name: string) => {
          const snapshots = await ctx.firestore().collection(name).where("pointId", "==", point.pointId).get();
          return snapshots.docs.map((snapshot) => ({ id: snapshot.id, ...snapshot.data() })).sort((a, b) => a.id.localeCompare(b.id));
        };
        state.operations = await read("pointOperations");
        state.entries = await read("pointEntries");
      });
      return state;
    }

    /** The point's real sequence: pieces available before the first cut and
     * after each cut in effective-date order. */
    async function sequence(entryId: string, corteIds: string[]): Promise<number[]> {
      const sold = new Map<string, number>();
      for (const id of corteIds) {
        const corte = await opOf(id);
        const units = (corte.saleAllocations as Array<{ allocations: Array<{ entryId: string; quantity: number }> }>)
          .flatMap((group) => group.allocations)
          .filter((allocation) => allocation.entryId === entryId)
          .reduce((sum, allocation) => sum + allocation.quantity, 0);
        sold.set(corte.effectiveDate, (sold.get(corte.effectiveDate) ?? 0) + units);
      }
      const available = (await entryOf(entryId)).quantity;
      return [...sold.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .reduce((acc, [, units]) => [...acc, acc[acc.length - 1] - units], [available]);
    }

    it("reduce 2 → 1 the first of three cuts: two left, sequence 5 → 4 → 3 → 2, later cuts untouched", async () => {
      const point = await seedPoint("pt594a", [{ id: "pe594a", entryDate: "2026-12-01", quantity: 5 }]);
      for (const [index, soldQty] of [2, 1, 1].entries()) {
        expect(resData(await sell(point, `a${index}`, `2026-12-1${index}`, soldQty))).toMatchObject({ registered: true });
      }
      const [first, second, third] = ["corte_a0", "corte_a1", "corte_a2"];
      // The mistaken history: 5 → 3 → 2 → 1.
      expect(await sequence("pe594a", [first, second, third])).toEqual([5, 3, 2, 1]);
      const laterBefore = await Promise.all([second, third].map(opOf));

      const request = {
        storeId: point.storeId, pointId: point.pointId, corteId: first, intentId: "a_reduce", motive: "Era una pieza, no dos",
        lines: [{ productId: point.productId, markedPriceCents: PRICE, soldQty: 1 }], writeOffs: [],
      };
      expect(resData(await callCutLegacy(operator.app, "correctPointCut", request))).toMatchObject({
        corrected: true, corteId: "corte_corr_a_reduce",
        totals: { grossSaleCents: 10000, commissionCents: 2000, netCents: 8000, soldCostCents: 5000, remainingUnits: 2 },
      });

      expect(await leftOf("pe594a")).toBe(2);
      // Recomposed with the cut as it should have been captured: 5 → 4 → 3 → 2.
      expect(await sequence("pe594a", ["corte_corr_a_reduce", second, third])).toEqual([5, 4, 3, 2]);
      // The replacement keeps ONE of the two pieces the original recorded.
      const replacement = await opOf("corte_corr_a_reduce");
      expect(replacement.saleAllocations).toEqual([{ lineIndex: 0, allocations: [{ entryId: "pe594a", quantity: 1 }] }]);
      expect(replacement).toMatchObject({
        kind: "corte", status: "pendiente_de_cobro", replacesCorteId: first, effectiveDate: "2026-12-10", commissionRate: 0.2,
      });
      expect(await opOf(first)).toMatchObject({ status: "anulado", replacedByCorteId: "corte_corr_a_reduce" });
      expect(await opOf("corr_a_reduce")).toMatchObject({
        kind: "correccion", corteId: first, newCorteId: "corte_corr_a_reduce", motive: "Era una pieza, no dos", confirmedBy: operator.uid,
      });
      // The other two cuts keep their fields, allocations and amounts.
      expect(await Promise.all([second, third].map(opOf))).toEqual(laterBefore);
      // The correction is a change to the period's point money: its revision moves.
      expect(await revisionOf(point.storeId, "2026-12")).toBe(4);
    });

    it("annul the first of three cuts (separate fixture): three left, later cuts untouched", async () => {
      const point = await seedPoint("pt594b", [{ id: "pe594b", entryDate: "2026-12-01", quantity: 5 }]);
      for (const [index, soldQty] of [2, 1, 1].entries()) {
        expect(resData(await sell(point, `b${index}`, `2026-12-1${index}`, soldQty))).toMatchObject({ registered: true });
      }
      const [first, second, third] = ["corte_b0", "corte_b1", "corte_b2"];
      expect(await leftOf("pe594b")).toBe(1);
      const laterBefore = await Promise.all([second, third].map(opOf));

      expect(resData(await callCutLegacy(operator.app, "annulPointCut", {
        storeId: point.storeId, pointId: point.pointId, corteId: first, intentId: "b_annul", motive: "Se capturó dos veces",
      }))).toMatchObject({ registered: true });

      expect(await leftOf("pe594b")).toBe(3);
      expect(await sequence("pe594b", [second, third])).toEqual([5, 4, 3]);
      expect(await opOf(first)).toMatchObject({ status: "anulado", annulmentOperationId: "anul_b_annul" });
      expect(await opOf("anul_b_annul")).toMatchObject({
        kind: "anulacion", corteId: first, motive: "Se capturó dos veces", confirmedBy: operator.uid,
      });
      expect(await Promise.all([second, third].map(opOf))).toEqual(laterBefore);
      expect(await revisionOf(point.storeId, "2026-12")).toBe(4);
    });

    it("keeps the original lots and releases only the excess: later cuts and the withdrawal keep their allocations", async () => {
      const point = await seedPoint("pt594c", [
        { id: "pe594c_1", entryDate: "2026-12-01", quantity: 3 },
        { id: "pe594c_2", entryDate: "2026-12-05", quantity: 3 },
        { id: "pe594c_3", entryDate: "2026-12-20", quantity: 4 },
      ]);
      const lots = ["pe594c_1", "pe594c_2", "pe594c_3"];
      const laterIds = ["corte_c1", "corte_c2", "reti_c_withdraw"];
      expect(resData(await sell(point, "c0", "2026-12-10", 4))).toMatchObject({ registered: true }); // lot 1 ×3 + lot 2 ×1
      expect(resData(await sell(point, "c1", "2026-12-15", 1))).toMatchObject({ registered: true }); // lot 2 ×1
      expect(resData(await callCutLegacy(operator.app, "withdrawFromPoint", {
        storeId: point.storeId, pointId: point.pointId, intentId: "c_withdraw", lines: [{ productId: point.productId, qty: 1 }],
      }))).toMatchObject({ withdrawn: true }); // lot 2 ×1 (FIFO)
      expect(resData(await sell(point, "c2", "2026-12-22", 1))).toMatchObject({ registered: true }); // lot 3 ×1
      expect(await Promise.all(lots.map(leftOf))).toEqual([0, 0, 3]);
      const laterBefore = await Promise.all(laterIds.map(opOf));

      // 4 → 2: lot 1 keeps two of its three pieces; lot 2 and the tail of lot 1 go back.
      expect(resData(await callCutLegacy(operator.app, "correctPointCut", {
        storeId: point.storeId, pointId: point.pointId, corteId: "corte_c0", intentId: "c_reduce", motive: "Eran 2, no 4",
        lines: [{ productId: point.productId, markedPriceCents: PRICE, soldQty: 2 }], writeOffs: [],
      }))).toMatchObject({ corrected: true });
      expect((await opOf("corte_corr_c_reduce")).saleAllocations).toEqual([
        { lineIndex: 0, allocations: [{ entryId: "pe594c_1", quantity: 2 }] },
      ]);
      // Only the excess (4 − 2 = 2 pieces) went back; lot 3 never took part.
      expect(await Promise.all(lots.map(leftOf))).toEqual([1, 1, 3]);
      expect(await Promise.all(laterIds.map(opOf))).toEqual(laterBefore);

      // Annulling the reduced cut hands its two pieces back; the withdrawal
      // that came after the original keeps every allocation it recorded.
      expect(resData(await callCutLegacy(operator.app, "annulPointCut", {
        storeId: point.storeId, pointId: point.pointId, corteId: "corte_corr_c_reduce", intentId: "c_annul", motive: "No fue venta",
      }))).toMatchObject({ registered: true });
      expect(await Promise.all(lots.map(leftOf))).toEqual([3, 1, 3]);
      expect(await Promise.all(laterIds.map(opOf))).toEqual(laterBefore);
    });

    it("annulling a cut that a later withdrawal closed over: its pieces come back and the withdrawal is untouched", async () => {
      const point = await seedPoint("pt594d", [{ id: "pe594d", entryDate: "2026-12-01", quantity: 5 }]);
      expect(resData(await sell(point, "d0", "2026-12-10", 2))).toMatchObject({ registered: true });
      expect(resData(await callCutLegacy(operator.app, "withdrawFromPoint", {
        storeId: point.storeId, pointId: point.pointId, intentId: "d_withdraw", lines: [{ productId: point.productId, qty: 3 }],
      }))).toMatchObject({ withdrawn: true });
      expect(await leftOf("pe594d")).toBe(0);
      const withdrawalBefore = await opOf("reti_d_withdraw");

      expect(resData(await callCutLegacy(operator.app, "annulPointCut", {
        storeId: point.storeId, pointId: point.pointId, corteId: "corte_d0", intentId: "d_annul", motive: "Se capturó dos veces",
      }))).toMatchObject({ registered: true });

      expect(await leftOf("pe594d")).toBe(2);
      expect(await opOf("reti_d_withdraw")).toEqual(withdrawalBefore);
    });

    it("an old client asking for MORE than the original with later movements keeps the refusal", async () => {
      const point = await seedPoint("pt594e", [{ id: "pe594e", entryDate: "2026-12-01", quantity: 5 }]);
      await sell(point, "e0", "2026-12-10", 2);
      await sell(point, "e1", "2026-12-12", 1);
      const firstBefore = await opOf("corte_e0");

      await expect(callCutLegacy(operator.app, "correctPointCut", {
        storeId: point.storeId, pointId: point.pointId, corteId: "corte_e0", intentId: "e_grow", motive: "Cliente antiguo",
        lines: [{ productId: point.productId, markedPriceCents: PRICE, soldQty: 4 }], writeOffs: [],
      })).rejects.toMatchObject({
        code: "functions/failed-precondition",
        message: expect.stringMatching(/no se realizó.*ventas, bajas o retiros posteriores/i),
      });

      expect(await opOf("corte_e0")).toEqual(firstBefore);
      expect(await leftOf("pe594e")).toBe(2);
      expect(await opExists("corr_e_grow")).toBe(false);
    });

    it("an old client's recapture only uses entries available on the cut's date", async () => {
      const point = await seedPoint("pt594f", [
        { id: "pe594f_1", entryDate: "2026-12-01", quantity: 2 },
        { id: "pe594f_2", entryDate: "2026-12-20", quantity: 5 },
      ]);
      const lots = ["pe594f_1", "pe594f_2"];
      expect(resData(await sell(point, "f0", "2026-12-10", 2))).toMatchObject({ registered: true });

      // Four pieces exist only if the lot delivered AFTER the cut's date counts.
      await expect(callCutLegacy(operator.app, "correctPointCut", {
        storeId: point.storeId, pointId: point.pointId, corteId: "corte_f0", intentId: "f_grow", motive: "Cliente antiguo",
        lines: [{ productId: point.productId, markedPriceCents: PRICE, soldQty: 4 }], writeOffs: [],
      })).rejects.toThrow(/faltan 2/i);
      expect(await Promise.all(lots.map(leftOf))).toEqual([0, 5]);
      expect(await opExists("corr_f_grow")).toBe(false);

      // Within what the cut's date offers, the recapture lands on that lot alone.
      const later = await seedPoint("pt594g", [
        { id: "pe594g_1", entryDate: "2026-12-01", quantity: 3 },
        { id: "pe594g_2", entryDate: "2026-12-20", quantity: 5 },
      ]);
      await sell(later, "g0", "2026-12-10", 1);
      expect(resData(await callCutLegacy(operator.app, "correctPointCut", {
        storeId: later.storeId, pointId: later.pointId, corteId: "corte_g0", intentId: "g_grow", motive: "Cliente antiguo",
        lines: [{ productId: later.productId, markedPriceCents: PRICE, soldQty: 2 }], writeOffs: [],
      }))).toMatchObject({ corrected: true });
      expect((await opOf("corte_corr_g_grow")).saleAllocations).toEqual([
        { lineIndex: 0, allocations: [{ entryId: "pe594g_1", quantity: 2 }] },
      ]);
      expect(await leftOf("pe594g_2")).toBe(5);
    });

    it("inconsistent evidence blocks every write", async () => {
      const point = await seedPoint("pt594h", [{ id: "pe594h", entryDate: "2026-12-01", quantity: 5 }]);
      await sell(point, "h0", "2026-12-10", 2);
      const original = await opOf("corte_h0");
      const correct = (intentId: string) => callCutLegacy(operator.app, "correctPointCut", {
        storeId: point.storeId, pointId: point.pointId, corteId: "corte_h0", intentId, motive: "Revisión",
        lines: [{ productId: point.productId, markedPriceCents: PRICE, soldQty: 1 }], writeOffs: [],
      });
      const annul = (intentId: string) => callCutLegacy(operator.app, "annulPointCut", {
        storeId: point.storeId, pointId: point.pointId, corteId: "corte_h0", intentId, motive: "Revisión",
      });
      const patchCut = (patch: Record<string, unknown>) => withAdmin("pointOperations/corte_h0", patch);

      // A recorded piece points at an entry that is not in the point.
      await patchCut({ saleAllocations: [{ lineIndex: 0, allocations: [{ entryId: "pe594h_missing", quantity: 2 }] }] });
      await expect(correct("h_a")).rejects.toThrow(/No se pudo comprobar la entrada/);
      await expect(annul("h_a")).rejects.toThrow(/No se pudo comprobar la entrada/);
      await patchCut({ saleAllocations: original.saleAllocations });

      // The entry holds less consumption than the cut recorded.
      await withAdmin("pointEntries/pe594h", { consumedQty: 1 });
      await expect(correct("h_b")).rejects.toThrow(/requiere revisión/);
      await expect(annul("h_b")).rejects.toThrow(/requiere revisión/);
      await withAdmin("pointEntries/pe594h", { consumedQty: 2 });

      // The lines and the allocations tell different stories.
      await patchCut({ lines: [{ productId: point.productId, markedPriceCents: PRICE, soldQty: 3 }] });
      await expect(correct("h_c")).rejects.toThrow(/no coincide con las piezas registradas/);
      await expect(annul("h_c")).rejects.toThrow(/no coincide con las piezas registradas/);
      await patchCut({ lines: original.lines });

      // A payment exists although the cut still says pendiente.
      await withAdmin("pointOperations/cobro_h_stray", {
        id: "cobro_h_stray", storeId: point.storeId, pointId: point.pointId, kind: "cobro", corteId: "corte_h0",
        amountCents: 16000, method: "cash", date: "2026-12-11", confirmedBy: "tx-user", confirmedAt: NOW,
      });
      await expect(correct("h_d")).rejects.toThrow(/ya tiene cobro registrado/);
      await expect(annul("h_d")).rejects.toThrow(/ya tiene cobro registrado/);
      await env.withSecurityRulesDisabled((ctx) => deleteDoc(doc(ctx.firestore(), "pointOperations/cobro_h_stray")));

      // Nothing was written: the cut and its entry are exactly as recorded.
      expect(await opOf("corte_h0")).toEqual(original);
      expect(await leftOf("pe594h")).toBe(3);
      for (const id of ["corr_h_a", "anul_h_a", "corr_h_b", "anul_h_b", "corr_h_c", "anul_h_c", "corr_h_d", "anul_h_d"]) {
        expect(await opExists(id)).toBe(false);
      }
    });

    it("a payment racing the annulment: exactly one lands and the pieces reconcile", async () => {
      const point = await seedPoint("pt594i", [{ id: "pe594i", entryDate: "2026-12-01", quantity: 5 }]);
      await sell(point, "i0", "2026-12-10", 2);
      const [paid, annulled] = await Promise.allSettled([
        callCutLegacy(operator.app, "registerPointCutPayment", {
          storeId: point.storeId, pointId: point.pointId, corteId: "corte_i0", intentId: "i_pay", method: "cash", date: "2026-12-11",
        }),
        callCutLegacy(operator.app, "annulPointCut", {
          storeId: point.storeId, pointId: point.pointId, corteId: "corte_i0", intentId: "i_annul", motive: "Carrera",
        }),
      ]);
      expect([paid, annulled].filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
      const corte = await opOf("corte_i0");
      const cobroExists = await opExists("cobro_i_pay");
      if (paid.status === "fulfilled") {
        expect(corte).toMatchObject({ status: "cobrado", paymentOperationId: "cobro_i_pay" });
        expect(cobroExists).toBe(true);
        expect(await leftOf("pe594i")).toBe(3);
      } else {
        expect(corte).toMatchObject({ status: "anulado", annulmentOperationId: "anul_i_annul" });
        expect(cobroExists).toBe(false);
        expect(await leftOf("pe594i")).toBe(5);
      }
    });

    it("a payment racing the correction: one lands, the other refuses, and the pieces reconcile", async () => {
      const point = await seedPoint("pt594j", [{ id: "pe594j", entryDate: "2026-12-01", quantity: 5 }]);
      await sell(point, "j0", "2026-12-10", 2);
      const [paid, corrected] = await Promise.allSettled([
        callCutLegacy(operator.app, "registerPointCutPayment", {
          storeId: point.storeId, pointId: point.pointId, corteId: "corte_j0", intentId: "j_pay", method: "cash", date: "2026-12-11",
        }),
        callCutLegacy(operator.app, "correctPointCut", {
          storeId: point.storeId, pointId: point.pointId, corteId: "corte_j0", intentId: "j_reduce", motive: "Carrera",
          lines: [{ productId: point.productId, markedPriceCents: PRICE, soldQty: 1 }], writeOffs: [],
        }),
      ]);
      expect([paid, corrected].filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
      const corte = await opOf("corte_j0");
      const [replacementExists, cobroExists] = await Promise.all([opExists("corte_corr_j_reduce"), opExists("cobro_j_pay")]);
      if (paid.status === "fulfilled") {
        expect(corte).toMatchObject({ status: "cobrado", paymentOperationId: "cobro_j_pay" });
        expect([replacementExists, cobroExists]).toEqual([false, true]);
        expect(await leftOf("pe594j")).toBe(3);
      } else {
        expect(corte).toMatchObject({ status: "anulado", replacedByCorteId: "corte_corr_j_reduce" });
        expect([replacementExists, cobroExists]).toEqual([true, false]);
        expect(await leftOf("pe594j")).toBe(4);
      }
    });

    it("a withdrawal racing the reduction: both land and the entry reconciles", async () => {
      const point = await seedPoint("pt594k", [{ id: "pe594k", entryDate: "2026-12-01", quantity: 10 }]);
      await sell(point, "k0", "2026-12-10", 3);
      const correct = () => callCutLegacy(operator.app, "correctPointCut", {
        storeId: point.storeId, pointId: point.pointId, corteId: "corte_k0", intentId: "k_reduce", motive: "Carrera",
        lines: [{ productId: point.productId, markedPriceCents: PRICE, soldQty: 2 }], writeOffs: [],
      });
      // #618: under load the emulator can kill the racing transaction —
      // "Transaction is invalid or closed" or a bare INTERNAL [500] —
      // read-then-write contention over the same entry; the production SDK
      // retries with backoff. Retry THAT signature only (up to twice, like
      // the SDK): any business refusal still fails the test, and the
      // business outcome must hold — both land, the entry reconciles.
      const emulatorContention = (reason: unknown) => {
        const code = String((reason as { code?: unknown })?.code ?? "");
        const message = String((reason as { message?: unknown })?.message ?? "");
        return /INTERNAL|invalid or closed/i.test(`${code} ${message}`);
      };
      let [withdrawn, firstCorrection] = await Promise.allSettled([
        callCutLegacy(operator.app, "withdrawFromPoint", {
          storeId: point.storeId, pointId: point.pointId, intentId: "k_withdraw", lines: [{ productId: point.productId, qty: 4 }],
        }),
        correct(),
      ]);
      expect(withdrawn.status).toBe("fulfilled");
      let corrected = firstCorrection;
      for (let attempt = 0; attempt < 2 && corrected.status === "rejected" && emulatorContention(corrected.reason); attempt++) {
        corrected = await correct().then(
          (value) => ({ status: "fulfilled" as const, value }),
          (reason) => ({ status: "rejected" as const, reason })
        );
      }
      if (corrected.status === "rejected") throw corrected.reason;
      if (withdrawn.status === "rejected") {
        // The correction can win before the withdrawal commits. That makes
        // the reviewed FIFO allocation stale; re-review the same capture
        // against the now-current point instead of accepting a hidden replan.
        withdrawn = await callCutLegacy(operator.app, "withdrawFromPoint", {
          storeId: point.storeId, pointId: point.pointId, intentId: "k_withdraw", lines: [{ productId: point.productId, qty: 4 }],
        }).then(
          (value) => ({ status: "fulfilled" as const, value }),
          (reason) => ({ status: "rejected" as const, reason })
        );
      }
      if (withdrawn.status === "rejected") throw withdrawn.reason;
      expect(corrected.status).toBe("fulfilled");
      // Whichever landed first: the reduced cut (2) + the withdrawal (4).
      expect((await entryOf("pe594k")).consumedQty).toBe(6);
      expect((await opOf("reti_k_withdraw")).entryAllocations).toEqual([{ entryId: "pe594k", quantity: 4 }]);
      expect((await opOf("corte_corr_k_reduce")).saleAllocations).toEqual([
        { lineIndex: 0, allocations: [{ entryId: "pe594k", quantity: 2 }] },
      ]);
    });

    it("a withdrawal racing the annulment that frees its pieces: reconciled either way", async () => {
      const point = await seedPoint("pt594l", [{ id: "pe594l", entryDate: "2026-12-01", quantity: 5 }]);
      await sell(point, "l0", "2026-12-10", 3);
      const [withdrawn, annulled] = await Promise.allSettled([
        callCutLegacy(operator.app, "withdrawFromPoint", {
          storeId: point.storeId, pointId: point.pointId, intentId: "l_withdraw", lines: [{ productId: point.productId, qty: 4 }],
        }),
        callCutLegacy(operator.app, "annulPointCut", {
          storeId: point.storeId, pointId: point.pointId, corteId: "corte_l0", intentId: "l_annul", motive: "Carrera",
        }),
      ]);
      expect(annulled.status).toBe("fulfilled");
      if (withdrawn.status === "fulfilled") {
        // The annulment landed first: four of the five freed pieces left the point.
        expect(await leftOf("pe594l")).toBe(1);
      } else {
        // The withdrawal saw only the two pieces left of the cut and refused.
        expect(await leftOf("pe594l")).toBe(5);
        expect(await opExists("reti_l_withdraw")).toBe(false);
      }
      expect(await opOf("corte_l0")).toMatchObject({ status: "anulado", annulmentOperationId: "anul_l_annul" });
    });

    it("a retry applies once, never moves the revision twice, and belongs to its store, point and cut", async () => {
      // Fixtures `a` (reduced) and `b` (annulled) from the cases above.
      const reduce = {
        storeId: "pt594a", pointId: "pt594a__mostrador", corteId: "corte_a0", intentId: "a_reduce", motive: "Era una pieza, no dos",
        lines: [{ productId: "p_pt594a", markedPriceCents: PRICE, soldQty: 1 }], writeOffs: [],
      };
      expect(resData(await callCutLegacy(operator.app, "correctPointCut", reduce))).toEqual({
        corrected: false, alreadyApplied: true, corteId: "corte_corr_a_reduce",
      });
      expect(await leftOf("pe594a")).toBe(2);
      expect(await revisionOf("pt594a", "2026-12")).toBe(4);

      const annul = { storeId: "pt594b", pointId: "pt594b__mostrador", corteId: "corte_b0", intentId: "b_annul", motive: "Se capturó dos veces" };
      expect(resData(await callCutLegacy(operator.app, "annulPointCut", annul))).toEqual({ registered: false, alreadyRegistered: true });
      expect(await leftOf("pe594b")).toBe(3);
      expect(await revisionOf("pt594b", "2026-12")).toBe(4);

      // The same intention asked from another store, or over another cut, is a
      // different movement: refused, never answered as an already-applied retry.
      for (const [app, payload] of [
        [outsider.app, { ...reduce, storeId: "pt-other", pointId: "pt-other__mostrador" }],
        [operator.app, { ...reduce, corteId: "corte_a1" }],
      ] as const) {
        await expect(callCutLegacy(app, "correctPointCut", payload)).rejects.toMatchObject({ code: "functions/already-exists" });
      }
      for (const [app, payload] of [
        [outsider.app, { ...annul, storeId: "pt-other", pointId: "pt-other__mostrador" }],
        [operator.app, { ...annul, corteId: "corte_b1" }],
      ] as const) {
        await expect(callCutLegacy(app, "annulPointCut", payload)).rejects.toMatchObject({ code: "functions/already-exists" });
      }
      expect(await revisionOf("pt594a", "2026-12")).toBe(4);
      expect(await revisionOf("pt594b", "2026-12")).toBe(4);
    });

    // ── #594 code review: a replacement stands where the ORIGINAL stood ──────
    // The later-movement guard reads a cut's place in the point's sequence. A
    // replacement is confirmed later than the cut it corrects, but its place
    // is still the original's: the root of the replacesCorteId chain, never
    // the time of the correction.
    const recapture = (
      point: { storeId: string; pointId: string; productId: string },
      corteId: string, intentId: string, soldQty: number, motive: string
    ) => callCutLegacy(operator.app, "correctPointCut", {
      storeId: point.storeId, pointId: point.pointId, corteId, intentId, motive,
      lines: [{ productId: point.productId, markedPriceCents: PRICE, soldQty }], writeOffs: [],
    });
    const annul = (
      point: { storeId: string; pointId: string; productId: string }, corteId: string, intentId: string
    ) => callCutLegacy(operator.app, "annulPointCut", {
      storeId: point.storeId, pointId: point.pointId, corteId, intentId, motive: "Se capturó dos veces",
    });

    it("a replacement stands where the original stood: growing it is refused like growing the original", async () => {
      const point = await seedPoint("pt594m", [{ id: "pe594m", entryDate: "2026-12-01", quantity: 5 }]);
      expect(resData(await sell(point, "m0", "2026-12-10", 2))).toMatchObject({ registered: true });
      expect(resData(await sell(point, "m1", "2026-12-12", 1))).toMatchObject({ registered: true });
      expect(await leftOf("pe594m")).toBe(2);

      // Growing the original straight to three is refused: the later cut took a piece.
      await expect(recapture(point, "corte_m0", "m_direct", 3, "Eran tres")).rejects.toThrow(/No se realizó.*ventas, bajas o retiros posteriores/i);
      expect(await leftOf("pe594m")).toBe(2);
      expect(await opExists("corr_m_direct")).toBe(false);

      // Reducing it to one piece is a correction that keeps its lot.
      expect(resData(await recapture(point, "corte_m0", "m_reduce", 1, "Era una pieza"))).toMatchObject({
        corrected: true, corteId: "corte_corr_m_reduce",
      });
      expect(await leftOf("pe594m")).toBe(3);
      expect(await opOf("corte_corr_m_reduce")).toMatchObject({ replacesCorteId: "corte_m0" });
      const before = await pointState(point);

      // Three pieces are available, but one is the later cut's: the replacement
      // is refused exactly like the original, and nothing moves.
      await expect(recapture(point, "corte_corr_m_reduce", "m_grow", 3, "Eran tres")).rejects.toThrow(/No se realizó.*ventas, bajas o retiros posteriores/i);
      expect(await pointState(point)).toEqual(before);
      expect(await revisionOf(point.storeId, "2026-12")).toBe(3);
      expect(await opExists("corte_corr_m_grow")).toBe(false);
    });

    it("preserves the exact historic commission on correction and rejects explicit null atomically", async () => {
      const point = await seedPoint("pt604_rate", [{ id: "pe604_rate", entryDate: "2026-12-01", quantity: 2 }]);
      await withAdmin("pointEntries/pe604_rate", { markedPriceCents: 25, unitCostCents: 0 });
      expect(resData(await callCutLegacy(operator.app, "registerPointCut", {
        storeId: point.storeId, pointId: point.pointId, intentId: "604_rate_origin", effectiveDate: "2026-12-10",
        commissionRate: 0.58, commissionRateDecimal: "0.57999999999999999",
        lines: [{ productId: point.productId, markedPriceCents: 25, soldQty: 1 }], writeOffs: [],
      }))).toMatchObject({ registered: true });
      await withAdmin("pointOperations/corte_604_rate_origin", { commissionRate: 0.58, commissionRateDecimal: "0.57999999999999999" });

      const before = await pointState(point);
      await expect(callCut(operator.app, "correctPointCut", {
        storeId: point.storeId, pointId: point.pointId, corteId: "corte_604_rate_origin", intentId: "604_rate_null", motive: "Revisar tasa",
        commissionRate: null,
        lines: [{ productId: point.productId, markedPriceCents: 25, soldQty: 1 }], writeOffs: [],
      })).rejects.toMatchObject({ code: "functions/invalid-argument" });
      expect(await pointState(point)).toEqual(before);
      expect(await revisionOf(point.storeId, "2026-12")).toBe(1);

      expect(resData(await callCut(operator.app, "correctPointCut", {
        storeId: point.storeId, pointId: point.pointId, corteId: "corte_604_rate_origin", intentId: "604_rate_omitted", motive: "Conservar tasa histórica",
        lines: [{ productId: point.productId, markedPriceCents: 25, soldQty: 1 }], writeOffs: [],
      }))).toMatchObject({ corrected: true, totals: { grossSaleCents: 25, commissionCents: 14, netCents: 11 } });
      expect(await opOf("corte_corr_604_rate_omitted")).toMatchObject({ commissionRate: 0.58, commissionRateDecimal: "0.57999999999999999" });
    });

    it("a three-deep chain (A → R1 → R2) keeps the original's place", async () => {
      const point = await seedPoint("pt594n", [{ id: "pe594n", entryDate: "2026-12-01", quantity: 6 }]);
      expect(resData(await sell(point, "n0", "2026-12-10", 3))).toMatchObject({ registered: true });
      expect(resData(await sell(point, "n1", "2026-12-12", 1))).toMatchObject({ registered: true });
      expect(await leftOf("pe594n")).toBe(2);
      expect(resData(await recapture(point, "corte_n0", "n_r1", 2, "Eran dos"))).toMatchObject({ corrected: true, corteId: "corte_corr_n_r1" });
      expect(resData(await recapture(point, "corte_corr_n_r1", "n_r2", 1, "Era una"))).toMatchObject({ corrected: true, corteId: "corte_corr_n_r2" });
      expect(await leftOf("pe594n")).toBe(4);
      expect(await opOf("corte_corr_n_r1")).toMatchObject({ status: "anulado", replacesCorteId: "corte_n0" });
      expect(await opOf("corte_corr_n_r2")).toMatchObject({ status: "pendiente_de_cobro", replacesCorteId: "corte_corr_n_r1" });
      const before = await pointState(point);

      // Four pieces are available and one is the later cut's: two corrections
      // later, the place is still the first cut's.
      await expect(recapture(point, "corte_corr_n_r2", "n_grow", 4, "Eran cuatro")).rejects.toThrow(/No se realizó.*ventas, bajas o retiros posteriores/i);
      expect(await pointState(point)).toEqual(before);
      expect(await revisionOf(point.storeId, "2026-12")).toBe(4);
      expect(await opExists("corte_corr_n_grow")).toBe(false);
    });

    it("the chain's own steps are not later movements: with nothing after the original, a replacement still grows", async () => {
      const point = await seedPoint("pt594o", [{ id: "pe594o", entryDate: "2026-12-01", quantity: 5 }]);
      expect(resData(await sell(point, "o0", "2026-12-10", 2))).toMatchObject({ registered: true });
      expect(resData(await recapture(point, "corte_o0", "o_r1", 1, "Era una pieza"))).toMatchObject({ corrected: true });
      // The motive was wrong: a second correction leaves the capture as it is.
      expect(resData(await recapture(point, "corte_corr_o_r1", "o_r2", 1, "La otra se regresó al almacén"))).toMatchObject({
        corrected: true, corteId: "corte_corr_o_r2",
      });
      expect(await leftOf("pe594o")).toBe(4);

      // No movement came after the original: the replacement can still take more.
      expect(resData(await recapture(point, "corte_corr_o_r2", "o_grow", 4, "Sí eran cuatro"))).toMatchObject({
        corrected: true, corteId: "corte_corr_o_grow",
        totals: { grossSaleCents: 40000, commissionCents: 8000, netCents: 32000 },
      });
      expect((await opOf("corte_corr_o_grow")).saleAllocations).toEqual([
        { lineIndex: 0, allocations: [{ entryId: "pe594o", quantity: 4 }] },
      ]);
      expect(await leftOf("pe594o")).toBe(1);
    });

    // ── #594 code review: the entries must still back every OTHER live movement ──
    // Restoring a cut hands pieces back. When an entry's counter does not
    // match what the point's movements hold, those pieces may be backing
    // another cut or withdrawal: the release is refused before any write.
    const COUNTER_MISMATCH_REQUIRES_SUPPORT = {
      code: "functions/failed-precondition",
      message: expect.stringMatching(/no se realizó.*revisión de soporte/i),
    };

    it("releasing pieces another cut still holds is refused: counter, cut and evidence stay as they are", async () => {
      const point = await seedPoint("pt594p", [{ id: "pe594p", entryDate: "2026-12-01", quantity: 5 }]);
      expect(resData(await sell(point, "p0", "2026-12-10", 2))).toMatchObject({ registered: true });
      expect(resData(await sell(point, "p1", "2026-12-11", 1))).toMatchObject({ registered: true });
      expect((await entryOf("pe594p")).consumedQty).toBe(3);
      // The counter drifts (only the test's admin SDK can corrupt it): one
      // consumed piece is no longer counted although both cuts still hold three.
      await withAdmin("pointEntries/pe594p", { consumedQty: 2 });
      const before = await pointState(point);

      await expect(annul(point, "corte_p0", "p_annul")).rejects.toMatchObject(COUNTER_MISMATCH_REQUIRES_SUPPORT);
      await expect(recapture(point, "corte_p0", "p_fix", 1, "Era una pieza")).rejects.toMatchObject(COUNTER_MISMATCH_REQUIRES_SUPPORT);

      // Nothing moved: the counter still says two, the first cut still waits
      // for its cobro and no anulación exists.
      expect(await pointState(point)).toEqual(before);
      expect((await entryOf("pe594p")).consumedQty).toBe(2);
      expect(await opOf("corte_p0")).toMatchObject({ status: "pendiente_de_cobro" });
      expect(await revisionOf(point.storeId, "2026-12")).toBe(2);
    });

    it("releasing pieces a withdrawal still holds is refused the same way", async () => {
      const point = await seedPoint("pt594q", [{ id: "pe594q", entryDate: "2026-12-01", quantity: 5 }]);
      expect(resData(await sell(point, "q0", "2026-12-10", 2))).toMatchObject({ registered: true });
      expect(resData(await callCutLegacy(operator.app, "withdrawFromPoint", {
        storeId: point.storeId, pointId: point.pointId, intentId: "q_w", lines: [{ productId: point.productId, qty: 1 }],
      }))).toMatchObject({ withdrawn: true });
      expect((await entryOf("pe594q")).consumedQty).toBe(3);
      expect((await opOf("reti_q_w")).entryAllocations).toEqual([{ entryId: "pe594q", quantity: 1 }]);
      await withAdmin("pointEntries/pe594q", { consumedQty: 2 });
      const before = await pointState(point);

      await expect(annul(point, "corte_q0", "q_annul")).rejects.toMatchObject(COUNTER_MISMATCH_REQUIRES_SUPPORT);

      expect(await pointState(point)).toEqual(before);
      expect((await entryOf("pe594q")).consumedQty).toBe(2);
      expect(await opOf("corte_q0")).toMatchObject({ status: "pendiente_de_cobro" });
      expect(await opExists("anul_q_annul")).toBe(false);
    });

    it("#619: inconsistent consumed count refuses annulment with support guidance and no writes", async () => {
      const point = await seedPoint("pt619a", [{ id: "pe619a", entryDate: "2026-12-01", quantity: 10 }]);
      expect(resData(await sell(point, "619a0", "2026-12-10", 4))).toMatchObject({ registered: true });
      expect(resData(await sell(point, "619a1", "2026-12-11", 3))).toMatchObject({ registered: true });
      expect((await entryOf("pe619a")).consumedQty).toBe(7);

      // Synthetic discrepancy: both cuts still allocate seven pieces, but the
      // stored counter says six. The operator must not be asked to repair it.
      await withAdmin("pointEntries/pe619a", { consumedQty: 6 });
      const before = await pointState(point);

      await expect(annul(point, "corte_619a0", "619a_annul")).rejects.toMatchObject({
        code: "functions/failed-precondition",
        message: expect.stringMatching(/No se realizó.*revisión de soporte/i),
      });

      expect(await pointState(point)).toEqual(before);
      expect((await entryOf("pe619a")).consumedQty).toBe(6);
      expect(await opOf("corte_619a0")).toMatchObject({ status: "pendiente_de_cobro" });
      expect(await opExists("anul_619a_annul")).toBe(false);
    });

    it("#619: a correction in an authorized month is rejected without writes", async () => {
      const point = await seedPoint("pt619-closed", [{ id: "pe619-closed", entryDate: "2026-12-01", quantity: 5 }]);
      await sell(point, "619_closed_cut", "2026-12-10", 2);
      await withAdmin("closes/close-619-2026-12", {
        id: "close-619-2026-12", storeId: point.storeId, period: "2026-12", status: "authorized", createdAt: NOW, updatedAt: NOW,
      });
      const before = await pointState(point);

      await expect(callCut(operator.app, "correctPointCut", {
        storeId: point.storeId, pointId: point.pointId, corteId: "corte_619_closed_cut", intentId: "619_closed_correct", motive: "Ajuste",
        lines: [{ productId: point.productId, markedPriceCents: PRICE, soldQty: 1 }], writeOffs: [],
      })).rejects.toThrow(/mes cerrado|sellado|cerrado/i);

      expect(await pointState(point)).toEqual(before);
      expect(await revisionOf(point.storeId, "2026-12")).toBe(1);
      expect(await opExists("corte_corr_619_closed_correct")).toBe(false);
    });

    it("#619: a fresh intent from a non-member cannot target another store", async () => {
      const point = await seedPoint("pt619-private", [{ id: "pe619-private", entryDate: "2026-12-01", quantity: 5 }]);
      await sell(point, "619_private_cut", "2026-12-10", 2);
      const before = await pointState(point);

      await expect(callCut(outsider.app, "correctPointCut", {
        storeId: point.storeId, pointId: point.pointId, corteId: "corte_619_private_cut", intentId: "619_fresh_cross_store", motive: "Ajuste",
        lines: [{ productId: point.productId, markedPriceCents: PRICE, soldQty: 1 }], writeOffs: [],
      })).rejects.toMatchObject({ code: "functions/permission-denied" });

      expect(await pointState(point)).toEqual(before);
      expect(await opExists("corte_corr_619_fresh_cross_store")).toBe(false);
    });

    it("#619: concurrent duplicate correction sends apply once", async () => {
      const point = await seedPoint("pt619-double", [{ id: "pe619-double", entryDate: "2026-12-01", quantity: 5 }]);
      await sell(point, "619_double_cut", "2026-12-10", 2);
      const request = {
        storeId: point.storeId, pointId: point.pointId, corteId: "corte_619_double_cut", intentId: "619_double_correct", motive: "Ajuste",
        lines: [{ productId: point.productId, markedPriceCents: PRICE, soldQty: 1 }], writeOffs: [],
      };

      const results = await Promise.all([callCut(operator.app, "correctPointCut", request), callCut(operator.app, "correctPointCut", request)]);

      expect(results.map((result) => resData(result).corrected).sort()).toEqual([false, true]);
      expect(results.filter((result) => resData(result).alreadyApplied === true)).toHaveLength(1);
      expect(await opExists("corte_corr_619_double_correct")).toBe(true);
      expect(await entryOf("pe619-double")).toMatchObject({ quantity: 5, consumedQty: 1 });
      expect(await revisionOf(point.storeId, "2026-12")).toBe(2);
    });

    it("#619: concurrent correction and sale never consume more than the entry quantity", async () => {
      const point = await seedPoint("pt619-race", [{ id: "pe619-race", entryDate: "2026-12-01", quantity: 5 }]);
      await sell(point, "619_race_source", "2026-12-10", 2);
      const before = await pointState(point);

      const [correction, sale] = await Promise.allSettled([
        callCut(operator.app, "correctPointCut", {
          storeId: point.storeId, pointId: point.pointId, corteId: "corte_619_race_source", intentId: "619_race_correct", motive: "Ajuste",
          lines: [{ productId: point.productId, markedPriceCents: PRICE, soldQty: 4 }], writeOffs: [],
        }),
        sell(point, "619_race_concurrent_sale", "2026-12-11", 2),
      ]);

      expect([correction.status, sale.status].filter((status) => status === "fulfilled")).toHaveLength(1);
      expect(await entryOf("pe619-race")).toMatchObject({ quantity: 5 });
      const entry = await entryOf("pe619-race");
      expect(entry.consumedQty).toBeLessThanOrEqual(entry.quantity);
      expect(await pointState(point)).not.toEqual(before);
      if (correction.status === "rejected") expect(await opExists("corte_corr_619_race_correct")).toBe(false);
      if (sale.status === "rejected") expect(await opExists("corte_619_race_concurrent_sale")).toBe(false);
    });

    it("consistent control: voiding the first cut is accepted and leaves the other cut's piece consumed", async () => {
      const point = await seedPoint("pt594r", [{ id: "pe594r", entryDate: "2026-12-01", quantity: 5 }]);
      expect(resData(await sell(point, "r0", "2026-12-10", 2))).toMatchObject({ registered: true });
      expect(resData(await sell(point, "r1", "2026-12-11", 1))).toMatchObject({ registered: true });
      // What the movements hold: three consumed pieces.
      await withAdmin("pointEntries/pe594r", { consumedQty: 3 });

      expect(resData(await annul(point, "corte_r0", "r_annul"))).toMatchObject({ registered: true });
      expect((await entryOf("pe594r")).consumedQty).toBe(1);
      expect(await opOf("corte_r0")).toMatchObject({ status: "anulado", annulmentOperationId: "anul_r_annul" });
      expect(await opOf("anul_r_annul")).toMatchObject({ kind: "anulacion", corteId: "corte_r0" });
      expect((await opOf("corte_r1")).status).toBe("pendiente_de_cobro");
    });

    it("consumption without an allocation record never refuses a release (a lower bound, not an exact match)", async () => {
      const point = await seedPoint("pt594s", [{ id: "pe594s", entryDate: "2026-12-01", quantity: 5 }]);
      expect(resData(await sell(point, "s0", "2026-12-10", 2))).toMatchObject({ registered: true });
      // A cut recorded before allocations existed: it holds a piece that no
      // evidence can trace back to its entry.
      await withAdmin("pointOperations/corte_s_legacy", {
        id: "corte_s_legacy", storeId: point.storeId, pointId: point.pointId, kind: "corte",
        status: "pendiente_de_cobro", effectiveDate: "2026-12-11", commissionRate: 0.2,
        lines: [{ productId: point.productId, markedPriceCents: PRICE, soldQty: 1 }],
        confirmedBy: "tx-user", confirmedAt: "2026-12-11T12:00:00.000Z",
      });
      await withAdmin("pointEntries/pe594s", { consumedQty: 3 });

      expect(resData(await annul(point, "corte_s0", "s_annul"))).toMatchObject({ registered: true });
      expect((await entryOf("pe594s")).consumedQty).toBe(1);
    });
  });
});

// #617 — the idempotent answer must match store, point AND payload: a
// repeated intent carrying a DIFFERENT load is refused, never answered as
// "already applied" (which would silently bless a different movement).
describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)("#617 la repetición de una intención comprueba la carga", () => {
  let env2: RulesTestEnvironment;
  let operator: { app: FirebaseApp; uid: string };
  const PT2 = "pt-store__seis17";
  const NOW2 = "2026-12-01T12:00:00.000Z";

  beforeAll(async () => {
    env2 = await initializeTestEnvironment({
      projectId: "store-os-dev",
      firestore: { rules: readFileSync("firestore.rules", "utf8") },
    });
    operator = await emulatedClientApp(`idem-op-${Date.now()}`);
    await env2.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      await setDoc(doc(fs, "users/tx-user617"), { role: "member" });
      await setDoc(doc(fs, "adminStores/pt-store"), { ownerUid: "tx-user617", memberUids: ["tx-user617", operator.uid] });
      await setDoc(doc(fs, "products/p1"), { id: "p1", storeId: "pt-store", name: "Reloj", variants: [], quantityOnHand: 0 });
      await setDoc(doc(fs, "points/" + PT2), {
        id: PT2, storeId: "pt-store", name: "Mostrador 617", active: true,
        priceTierId: "t_retail", commissionRate: 0.2, createdAt: NOW2, updatedAt: NOW2,
      });
      await setDoc(doc(fs, "pointEntries/pe-617"), {
        id: "pe-617", storeId: "pt-store", pointId: PT2, productId: "p1", productName: "Reloj",
        entryDate: "2026-11-01", quantity: 10, consumedQty: 0, markedPriceCents: 10000,
        unitCostCents: 5000, createdAt: NOW2, updatedAt: NOW2,
      });
    });
  });
  afterAll(async () => { await env2?.cleanup(); });

  const cut = (intentId: string, soldQty: number) => callCut(operator.app, "registerPointCut", {
    storeId: "pt-store", pointId: PT2, intentId, effectiveDate: "2026-12-05", commissionRate: 0.2,
    lines: [{ productId: "p1", markedPriceCents: 10000, soldQty }],
    expectedSaleAllocations: [{ lineIndex: 0, allocations: [{ entryId: "pe-617", quantity: soldQty }] }],
    expectedWriteOffAllocations: [],
  });

  it("cobro: la misma carga responde idempotente; otra carga con el mismo intento se rechaza", async () => {
    await cut("cut-617-pay", 5);
    const pay = (method: string, date: string) => callCut(operator.app, "registerPointCutPayment", {
      storeId: "pt-store", pointId: PT2, corteId: "corte_cut-617-pay", intentId: "pay-617", method, date,
    });
    expect((await pay("cash", "2026-12-06")).data).toMatchObject({ registered: true });
    expect((await pay("cash", "2026-12-06")).data).toMatchObject({ registered: false, alreadyRegistered: true });
    await expect(pay("transfer", "2026-12-07")).rejects.toMatchObject({ code: "functions/already-exists" });
  });

  it("anulación: el mismo motivo responde idempotente; otro motivo con el mismo intento se rechaza", async () => {
    await cut("cut-617-ann", 2);
    const annul = (motive: string) => callCut(operator.app, "annulPointCut", {
      storeId: "pt-store", pointId: PT2, corteId: "corte_cut-617-ann", intentId: "ann-617", motive,
    });
    expect((await annul("Me equivoqué")).data).toMatchObject({ registered: true });
    expect((await annul("Me equivoqué")).data).toMatchObject({ registered: false, alreadyRegistered: true });
    await expect(annul("Otro motivo")).rejects.toMatchObject({ code: "functions/already-exists" });
  });

  it("corrección: la misma captura responde idempotente; otra captura con el mismo intento se rechaza", async () => {
    await cut("cut-617-cor", 3);
    const correct = (soldQty: number) => callCut(operator.app, "correctPointCut", {
      storeId: "pt-store", pointId: PT2, corteId: "corte_cut-617-cor", intentId: "cor-617", motive: "Eran menos",
      lines: [{ productId: "p1", markedPriceCents: 10000, soldQty }],
    });
    expect((await correct(2)).data).toMatchObject({ corrected: true });
    expect((await correct(2)).data).toMatchObject({ corrected: false, alreadyApplied: true });
    await expect(correct(1)).rejects.toMatchObject({ code: "functions/already-exists" });
  });
});

// #598 — the server half of «vender desde el inventario»: the operator's
// selection travels as the allocations she reviewed, and the callable
// revalidates them against the fresh plan INSIDE the transaction (a concurrent
// move refuses the cut instead of selling other pieces). Own store and point,
// so nothing here depends on the order of the suite above.
describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)("#598 revalidación de asignaciones y observaciones (registerPointCut)", () => {
  let env2: RulesTestEnvironment;
  let reader: Firestore;
  let operator: { app: FirebaseApp; uid: string };
  let concurrentOperator: { app: FirebaseApp; uid: string };
  const STORE = "rx-store";
  const RX = "rx-store__vitrina";
  const base = { storeId: STORE, pointId: RX, effectiveDate: "2026-11-21", commissionRate: 0.2 };
  // Lots: «Collar» arrived twice at two prices, «Aretes» once.
  const LOTS = ["pe-rx-a", "pe-rx-b", "pe-rx-c"];
  const consumed = async () =>
    Promise.all(LOTS.map((id) => getDoc(doc(reader, `pointEntries/${id}`)).then((snap) => snap.data()!.consumedQty)));
  const corteDoc = async (id: string) => getDoc(doc(reader, `pointOperations/${id}`)).then((snap) => snap.data());
  const sale = { productId: "p1", markedPriceCents: 10000, soldQty: 1 };

  beforeAll(async () => {
    env2 = await initializeTestEnvironment({
      projectId: "store-os-dev",
      firestore: { rules: readFileSync("firestore.rules", "utf8") },
    });
    operator = await emulatedClientApp(`rx-op-${Date.now()}`);
    concurrentOperator = await emulatedClientApp(`rx-op-concurrent-${Date.now()}`);
    // The test environment's client carries its own Firestore types.
    reader = env2.authenticatedContext("rx-user").firestore() as unknown as Firestore;
    await env2.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      await setDoc(doc(fs, "users/rx-user"), { role: "member" });
      await setDoc(doc(fs, `adminStores/${STORE}`), { ownerUid: "rx-user", memberUids: ["rx-user", operator.uid, concurrentOperator.uid] });
      await setDoc(doc(fs, "products/p1"), { storeId: STORE, name: "Collar", variants: [], quantityOnHand: 0 });
      await setDoc(doc(fs, "products/p2"), { storeId: STORE, name: "Aretes", variants: [], quantityOnHand: 0 });
      await setDoc(doc(fs, `points/${RX}`), {
        id: RX, storeId: STORE, name: "Vitrina", active: true,
        priceTierId: "t_retail", commissionRate: 0.2, createdAt: NOW, updatedAt: NOW,
      });
      const lot = (id: string, productId: string, productName: string, entryDate: string, markedPriceCents: number) =>
        setDoc(doc(fs, `pointEntries/${id}`), {
          id, storeId: STORE, pointId: RX, productId, productName, entryDate,
          quantity: 4, consumedQty: 0, markedPriceCents, unitCostCents: 4000, createdAt: NOW, updatedAt: NOW,
        });
      await lot("pe-rx-a", "p1", "Collar", "2026-11-01", 10000);
      await lot("pe-rx-b", "p1", "Collar", "2026-11-05", 12000);
      await lot("pe-rx-c", "p2", "Aretes", "2026-11-02", 10000);
    });
  });
  afterAll(async () => {
    await env2?.cleanup();
  });

  it("venta: las asignaciones que coinciden con lo revisado registran y consumen de esa entrega", async () => {
    const expected = [{ lineIndex: 0, allocations: [{ entryId: "pe-rx-a", quantity: 3 }] }];
    const res = await callCut(operator.app, "registerPointCut", {
      ...base, intentId: "rx-sale-ok", lines: [{ productId: "p1", markedPriceCents: 10000, soldQty: 3 }],
      expectedSaleAllocations: expected, expectedWriteOffAllocations: [],
    });
    expect(resData(res)).toMatchObject({ registered: true, corteId: "corte_rx-sale-ok" });
    expect(await consumed()).toEqual([3, 0, 0]);
    const corte = (await corteDoc("corte_rx-sale-ok"))!;
    expect(corte.saleAllocations).toEqual(expected);
    expect(corte.writeOffAllocations).toEqual([]);
  });

  it("venta: una vista previa desactualizada (otra entrega u otra cantidad) se rechaza y no cambia nada", async () => {
    const stale = [
      // The $120 lot, not the $100 one the line sells at.
      [{ lineIndex: 0, allocations: [{ entryId: "pe-rx-b", quantity: 1 }] }],
      // Another quantity than the one reviewed.
      [{ lineIndex: 0, allocations: [{ entryId: "pe-rx-a", quantity: 2 }] }],
    ];
    for (const [index, expected] of stale.entries()) {
      await expect(callCut(operator.app, "registerPointCut", {
        ...base, intentId: `rx-sale-stale-${index}`, lines: [sale], expectedSaleAllocations: expected,
        expectedWriteOffAllocations: [],
      })).rejects.toThrow(/Cambió el inventario del corte/);
      expect(await corteDoc(`corte_rx-sale-stale-${index}`)).toBeUndefined();
    }
    expect(await consumed()).toEqual([3, 0, 0]);
  });

  it("rechaza vender una variante que ya no existe en la ficha del producto", async () => {
    const intentId = `rx-removed-variant-${Date.now()}`;
    await env2.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      await setDoc(doc(fs, "products/rx-variant"), {
        storeId: STORE, name: "Anillo", variants: [{ id: "v-rx", color: "Plata" }], quantityOnHand: 0,
      });
      await setDoc(doc(fs, "pointEntries/pe-rx-variant"), {
        id: "pe-rx-variant", storeId: STORE, pointId: RX, productId: "rx-variant", variantId: "v-rx",
        productName: "Anillo", variantColor: "Plata", entryDate: "2026-11-01", quantity: 2, consumedQty: 0,
        markedPriceCents: 10000, unitCostCents: 4000, createdAt: NOW, updatedAt: NOW,
      });
      // This represents the operator removing the variant after the point was stocked.
      await setDoc(doc(fs, "products/rx-variant"), { storeId: STORE, name: "Anillo", variants: [], quantityOnHand: 0 });
    });
    await expect(callCut(operator.app, "registerPointCut", {
      ...base, intentId, lines: [{ ...sale, productId: "rx-variant", variantId: "v-rx" }],
      expectedSaleAllocations: [{ lineIndex: 0, allocations: [{ entryId: "pe-rx-variant", quantity: 1 }] }],
      expectedWriteOffAllocations: [],
    })).rejects.toThrow(/variante|diseño|color/i);
    expect(await getDoc(doc(reader, "pointEntries/pe-rx-variant")).then((snap) => snap.data()!.consumedQty)).toBe(0);
    expect(await corteDoc(`corte_${intentId}`)).toBeUndefined();
  });

  it("revalida colores y estado del producto en ventas y correcciones", async () => {
    await env2.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      await setDoc(doc(fs, "products/rx-required-variant"), {
        storeId: STORE, name: "Anillo", variants: [{ id: "v-required", color: "Oro" }], quantityOnHand: 0,
      });
      await setDoc(doc(fs, "pointEntries/pe-rx-required-variant"), {
        id: "pe-rx-required-variant", storeId: STORE, pointId: RX, productId: "rx-required-variant",
        variantId: "v-required", productName: "Anillo", entryDate: "2026-11-01", quantity: 2, consumedQty: 0,
        markedPriceCents: 10000, createdAt: NOW, updatedAt: NOW,
      });
      await setDoc(doc(fs, "products/rx-archived"), {
        storeId: STORE, name: "Bufanda", status: "archived", variants: [], quantityOnHand: 0,
      });
      await setDoc(doc(fs, "pointEntries/pe-rx-archived"), {
        id: "pe-rx-archived", storeId: STORE, pointId: RX, productId: "rx-archived",
        productName: "Bufanda", entryDate: "2026-11-01", quantity: 2, consumedQty: 0,
        markedPriceCents: 10000, createdAt: NOW, updatedAt: NOW,
      });
      await setDoc(doc(fs, "products/rx-correct-variant"), {
        storeId: STORE, name: "Collar", variants: [{ id: "v-correct", color: "Plata" }], quantityOnHand: 0,
      });
      await setDoc(doc(fs, "pointEntries/pe-rx-correct-variant"), {
        id: "pe-rx-correct-variant", storeId: STORE, pointId: RX, productId: "rx-correct-variant",
        variantId: "v-correct", productName: "Collar", entryDate: "2026-11-01", quantity: 2, consumedQty: 0,
        markedPriceCents: 10000, createdAt: NOW, updatedAt: NOW,
      });
    });

    await expect(callCut(operator.app, "registerPointCut", {
      ...base, intentId: "rx-needs-variant", lines: [{ productId: "rx-required-variant", markedPriceCents: 10000, soldQty: 1 }],
      expectedSaleAllocations: [{ lineIndex: 0, allocations: [{ entryId: "pe-rx-required-variant", quantity: 1 }] }],
      expectedWriteOffAllocations: [],
    })).rejects.toThrow(/color elegido/i);
    await expect(callCut(operator.app, "registerPointCut", {
      ...base, intentId: "rx-archived-cut", lines: [{ productId: "rx-archived", markedPriceCents: 10000, soldQty: 1 }],
      expectedSaleAllocations: [{ lineIndex: 0, allocations: [{ entryId: "pe-rx-archived", quantity: 1 }] }],
      expectedWriteOffAllocations: [],
    })).rejects.toThrow(/archivado/i);

    const originalId = "corte_rx-correct-variant-origin";
    await callCut(operator.app, "registerPointCut", {
      ...base, intentId: "rx-correct-variant-origin",
      lines: [{ productId: "rx-correct-variant", variantId: "v-correct", markedPriceCents: 10000, soldQty: 1 }],
      expectedSaleAllocations: [{ lineIndex: 0, allocations: [{ entryId: "pe-rx-correct-variant", quantity: 1 }] }],
      expectedWriteOffAllocations: [],
    });
    await expect(callCut(operator.app, "correctPointCut", {
      storeId: STORE, pointId: RX, corteId: originalId, intentId: "rx-correct-variant-missing",
      motive: "Ajuste de prueba", lines: [{ productId: "rx-correct-variant", markedPriceCents: 10000, soldQty: 1 }],
      writeOffs: [],
    })).rejects.toThrow(/color elegido/i);
    expect((await corteDoc(originalId))?.status).toBe("pendiente_de_cobro");
    expect(await getDoc(doc(reader, "pointEntries/pe-rx-correct-variant")).then((snap) => snap.data()!.consumedQty)).toBe(1);
  });

  it("usa el id real del documento y excluye entradas de otra tienda", async () => {
    await env2.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      await setDoc(doc(fs, "products/rx-docid"), { storeId: STORE, name: "Aretes", variants: [], quantityOnHand: 0 });
      await setDoc(doc(fs, "pointEntries/pe-rx-docid"), {
        id: "stale-data-id", storeId: STORE, pointId: RX, productId: "rx-docid", productName: "Aretes",
        entryDate: "2026-11-02", quantity: 2, consumedQty: 0, markedPriceCents: 10000, createdAt: NOW, updatedAt: NOW,
      });
      await setDoc(doc(fs, "pointEntries/pe-rx-other-store"), {
        id: "pe-rx-other-store", storeId: "another-store", pointId: RX, productId: "rx-docid", productName: "Aretes",
        entryDate: "2026-11-01", quantity: 2, consumedQty: 0, markedPriceCents: 10000, createdAt: NOW, updatedAt: NOW,
      });
    });

    const result = await callCut(operator.app, "registerPointCut", {
      ...base, intentId: "rx-docid-cut", lines: [{ productId: "rx-docid", markedPriceCents: 10000, soldQty: 1 }],
      expectedSaleAllocations: [{ lineIndex: 0, allocations: [{ entryId: "pe-rx-docid", quantity: 1 }] }],
      expectedWriteOffAllocations: [],
    });
    expect(resData(result)).toMatchObject({ registered: true });
    await env2.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      expect((await fs.collection("pointEntries").doc("pe-rx-docid").get()).get("consumedQty")).toBe(1);
      expect((await fs.collection("pointEntries").doc("pe-rx-other-store").get()).get("consumedQty")).toBe(0);
    });
  });

  it("asignaciones esperadas mal formadas: rechazo de argumentos y sin cambios", async () => {
    const malformed = [{}, null, 5, "x", [null], [{ lineIndex: 0 }], [[]], [{ lineIndex: 0, allocations: [{}] }]];
    for (const [index, expected] of malformed.entries()) {
      await expect(callCut(operator.app, "registerPointCut", {
        ...base, intentId: `rx-sale-bad-${index}`, lines: [sale], expectedSaleAllocations: expected,
        expectedWriteOffAllocations: [],
      })).rejects.toThrow(/Revisa las entradas seleccionadas/);
      expect(await corteDoc(`corte_rx-sale-bad-${index}`)).toBeUndefined();
    }
    expect(await consumed()).toEqual([3, 0, 0]);
  });

  it("bajas: la asignación que coincide registra; una desactualizada se rechaza sin cambiar nada", async () => {
    // A baja takes the oldest pieces whatever their price: one is left of the
    // first delivery, so two come one from each delivery.
    const loss = { productId: "p1", markedPriceCents: 10000, qty: 2, reason: "Rota en vitrina" };
    const res = await callCut(operator.app, "registerPointCut", {
      ...base, intentId: "rx-loss-ok", lines: [], writeOffs: [loss],
      expectedSaleAllocations: [],
      expectedWriteOffAllocations: [{ lineIndex: 0, allocations: [{ entryId: "pe-rx-a", quantity: 1 }, { entryId: "pe-rx-b", quantity: 1 }] }],
    });
    expect(resData(res)).toMatchObject({ registered: true });
    expect(await consumed()).toEqual([4, 1, 0]);

    await expect(callCut(operator.app, "registerPointCut", {
      ...base, intentId: "rx-loss-stale", lines: [], writeOffs: [loss],
      expectedSaleAllocations: [],
      expectedWriteOffAllocations: [{ lineIndex: 0, allocations: [{ entryId: "pe-rx-a", quantity: 2 }] }],
    })).rejects.toThrow(/Cambió el inventario del corte/);
    expect(await corteDoc("corte_rx-loss-stale")).toBeUndefined();
    expect(await consumed()).toEqual([4, 1, 0]);
  });

  it("observaciones: se guardan recortadas; más de 500 caracteres o un tipo distinto se rechazan; sólo espacios no se guardan", async () => {
    const lines = [{ productId: "p2", markedPriceCents: 10000, soldQty: 1 }];
    await callCut(operator.app, "registerPointCut", {
      ...base, intentId: "rx-obs-ok", lines, observations: "  Cliente recogió en la tarde  ",
      expectedSaleAllocations: [{ lineIndex: 0, allocations: [{ entryId: "pe-rx-c", quantity: 1 }] }], expectedWriteOffAllocations: [],
    });
    expect((await corteDoc("corte_rx-obs-ok"))!.observations).toBe("Cliente recogió en la tarde");

    await callCut(operator.app, "registerPointCut", {
      ...base, intentId: "rx-obs-500", lines, observations: "a".repeat(500),
      expectedSaleAllocations: [{ lineIndex: 0, allocations: [{ entryId: "pe-rx-c", quantity: 1 }] }], expectedWriteOffAllocations: [],
    });
    expect((await corteDoc("corte_rx-obs-500"))!.observations).toHaveLength(500);

    const rejected = ["a".repeat(501), 25, ["una"], { text: "x" }];
    for (const [index, observations] of rejected.entries()) {
      await expect(callCut(operator.app, "registerPointCut", {
        ...base, intentId: `rx-obs-bad-${index}`, lines, observations,
        expectedSaleAllocations: [{ lineIndex: 0, allocations: [{ entryId: "pe-rx-c", quantity: 1 }] }],
        expectedWriteOffAllocations: [],
      })).rejects.toThrow(/hasta 500 caracteres/);
      expect(await corteDoc(`corte_rx-obs-bad-${index}`)).toBeUndefined();
    }

    await callCut(operator.app, "registerPointCut", {
      ...base, intentId: "rx-obs-blank", lines, observations: "   ",
      expectedSaleAllocations: [{ lineIndex: 0, allocations: [{ entryId: "pe-rx-c", quantity: 1 }] }], expectedWriteOffAllocations: [],
    });
    expect(await corteDoc("corte_rx-obs-blank")).not.toHaveProperty("observations");
    // Three cuts of one «Aretes» each.
    expect(await consumed()).toEqual([4, 1, 3]);
  });

  it("rechaza venta de cantidad cero antes de escribir operación o inventario", async () => {
    const consumedBefore = await consumed();
    await expect(callCut(operator.app, "registerPointCut", {
      ...base, intentId: "rx-zero-quantity", lines: [{ productId: "p2", markedPriceCents: 10000, soldQty: 0 }],
      expectedSaleAllocations: [], expectedWriteOffAllocations: [],
    })).rejects.toMatchObject({ code: "functions/invalid-argument" });
    expect(await corteDoc("corte_rx-zero-quantity")).toBeUndefined();
    expect(await consumed()).toEqual(consumedBefore);
  });

  it("recupera una intención persistida por callable tras una nueva llamada y niega mutación directa del cliente", async () => {
    await env2.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      await setDoc(doc(fs, "products/rx-durable-product"), { storeId: STORE, name: "Collar de recuperación", variants: [], quantityOnHand: 0 });
      await setDoc(doc(fs, "pointEntries/pe-rx-durable"), {
        id: "pe-rx-durable", storeId: STORE, pointId: RX, productId: "rx-durable-product", productName: "Collar de recuperación",
        entryDate: "2026-11-01", quantity: 2, consumedQty: 0, markedPriceCents: 10000, unitCostCents: 4000, createdAt: NOW, updatedAt: NOW,
      });
    });
    const payload = {
      ...base, intentId: "rx-durable-cut",
      lines: [{ productId: "rx-durable-product", markedPriceCents: 10000, soldQty: 1 }],
      writeOffs: [], expectedSaleAllocations: [{ lineIndex: 0, allocations: [{ entryId: "pe-rx-durable", quantity: 1 }] }],
      expectedWriteOffAllocations: [],
    };
    await expect(setDoc(doc(reader, "pointOperationIntents/direct-write"), {
      storeId: STORE, pointId: RX, ownerUid: "rx-user", kind: "cut", intentId: "spoof", payload,
    })).rejects.toThrow();
    await expect(setDoc(doc(reader, "pointEntries/pe-rx-a"), { consumedQty: 1 })).rejects.toThrow();
    await expect(setDoc(doc(reader, "pointOperations/direct-write"), { storeId: STORE })).rejects.toThrow();

    await expect(callCut(operator.app, "managePointOperationIntent", {
      action: "save", storeId: STORE, pointId: RX, kind: "cut", payload,
    })).resolves.toMatchObject({ data: { saved: true } });
    const afterReload = await callCut(operator.app, "managePointOperationIntent", {
      action: "load", storeId: STORE, pointId: RX, kind: "cut",
    });
    expect(afterReload.data).toMatchObject({ intent: { intentId: payload.intentId, payload } });
    await expect(callCut(operator.app, "managePointOperationIntent", {
      action: "clear", storeId: STORE, pointId: RX, kind: "cut", intentId: payload.intentId,
    })).resolves.toMatchObject({ data: { cleared: false } });

    await expect(callCut(operator.app, "registerPointCut", payload)).resolves.toMatchObject({ data: { registered: true } });

    await expect(callCut(operator.app, "managePointOperationIntent", {
      action: "clear", storeId: STORE, pointId: RX, kind: "cut", intentId: payload.intentId,
    })).resolves.toMatchObject({ data: { cleared: true } });
    await expect(callCut(operator.app, "managePointOperationIntent", {
      action: "load", storeId: STORE, pointId: RX, kind: "cut",
    })).resolves.toMatchObject({ data: { intent: null } });

    const refusedPayload = {
      ...payload, intentId: "rx-durable-refused",
      expectedSaleAllocations: [{ lineIndex: 0, allocations: [{ entryId: "pe-rx-b", quantity: 1 }] }],
    };
    await callCut(operator.app, "managePointOperationIntent", {
      action: "save", storeId: STORE, pointId: RX, kind: "cut", payload: refusedPayload,
    });
    await expect(callCut(operator.app, "registerPointCut", refusedPayload)).rejects.toMatchObject({
      code: "functions/failed-precondition",
    });
    await expect(callCut(operator.app, "managePointOperationIntent", {
      action: "clear", storeId: STORE, pointId: RX, kind: "cut", intentId: refusedPayload.intentId,
    })).resolves.toMatchObject({ data: { cleared: true } });

    const refusedWithdraw = {
      storeId: STORE, pointId: RX, intentId: "rx-durable-withdraw-refused",
      lines: [{ productId: "rx-durable-product", qty: 1 }], expectedAllocations: [{ entryId: "pe-rx-missing", quantity: 1 }],
    };
    await callCut(operator.app, "managePointOperationIntent", {
      action: "save", storeId: STORE, pointId: RX, kind: "withdraw", payload: refusedWithdraw,
    });
    await expect(callCut(operator.app, "withdrawFromPoint", refusedWithdraw)).rejects.toMatchObject({
      code: "functions/failed-precondition",
    });
    await expect(callCut(operator.app, "managePointOperationIntent", {
      action: "clear", storeId: STORE, pointId: RX, kind: "withdraw", intentId: refusedWithdraw.intentId,
    })).resolves.toMatchObject({ data: { cleared: true } });
  });

  it("si otra sesión agota la entrega revisada, omitir asignaciones no consume la siguiente", async () => {
    await env2.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      await setDoc(doc(fs, "products/rx-p3"), { storeId: STORE, name: "Anillo", sku: "RX3", prices: { t_retail: 100 }, quantityOnHand: 0 });
      for (const [id, entryDate] of [["pe-rx-d", "2026-11-01"], ["pe-rx-e", "2026-11-05"]]) {
        await setDoc(doc(fs, `pointEntries/${id}`), {
          id, storeId: STORE, pointId: RX, productId: "rx-p3", productName: "Anillo", entryDate,
          quantity: 2, consumedQty: 0, markedPriceCents: 10000, unitCostCents: 4000, createdAt: NOW, updatedAt: NOW,
        });
      }
    });
    const sale = [{ productId: "rx-p3", markedPriceCents: 10000, soldQty: 2 }];
    const reviewed = [{ lineIndex: 0, allocations: [{ entryId: "pe-rx-d", quantity: 2 }] }];
    await callCut(concurrentOperator.app, "registerPointCut", {
      ...base, intentId: "rx-concurrent-a", lines: sale,
      expectedSaleAllocations: reviewed, expectedWriteOffAllocations: [],
    });

    await expect(callCut(operator.app, "registerPointCut", {
      ...base, intentId: "rx-omitted-sale", lines: sale, expectedWriteOffAllocations: [],
    })).rejects.toThrow(/asignaciones|entradas seleccionadas|revisa/i);
    expect(await getDoc(doc(reader, "pointEntries/pe-rx-d")).then((snap) => snap.data()!.consumedQty)).toBe(2);
    expect(await getDoc(doc(reader, "pointEntries/pe-rx-e")).then((snap) => snap.data()!.consumedQty)).toBe(0);
    expect(await corteDoc("corte_rx-omitted-sale")).toBeUndefined();
  });

  it("omitir las asignaciones de una baja se rechaza sin consumir ni registrar", async () => {
    await env2.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      await setDoc(doc(fs, "products/rx-p4"), { storeId: STORE, name: "Arete", sku: "RX4", prices: { t_retail: 100 }, quantityOnHand: 0 });
      await setDoc(doc(fs, "pointEntries/pe-rx-f"), {
        id: "pe-rx-f", storeId: STORE, pointId: RX, productId: "rx-p4", productName: "Arete", entryDate: "2026-11-01",
        quantity: 2, consumedQty: 0, markedPriceCents: 10000, unitCostCents: 4000, createdAt: NOW, updatedAt: NOW,
      });
    });
    await expect(callCut(operator.app, "registerPointCut", {
      ...base, intentId: "rx-omitted-writeoff", lines: [], writeOffs: [{ productId: "rx-p4", qty: 1, reason: "Rota" }],
      expectedSaleAllocations: [],
    })).rejects.toThrow(/asignaciones|entradas seleccionadas|revisa/i);
    expect(await getDoc(doc(reader, "pointEntries/pe-rx-f")).then((snap) => snap.data()!.consumedQty)).toBe(0);
    expect(await corteDoc("corte_rx-omitted-writeoff")).toBeUndefined();
  });

  it("una intención de corte existente rechaza una captura con cantidades distintas", async () => {
    await env2.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      await setDoc(doc(fs, "products/rx-p5"), { storeId: STORE, name: "Pulsera", sku: "RX5", prices: { t_retail: 100 }, quantityOnHand: 0 });
      await setDoc(doc(fs, "pointEntries/pe-rx-g"), {
        id: "pe-rx-g", storeId: STORE, pointId: RX, productId: "rx-p5", productName: "Pulsera", entryDate: "2026-11-01",
        quantity: 4, consumedQty: 0, markedPriceCents: 10000, unitCostCents: 4000, createdAt: NOW, updatedAt: NOW,
      });
    });
    const request = (qty: number) => ({
      ...base, intentId: "rx-payload-cut", lines: [{ productId: "rx-p5", markedPriceCents: 10000, soldQty: qty }],
      expectedSaleAllocations: [{ lineIndex: 0, allocations: [{ entryId: "pe-rx-g", quantity: qty }] }],
      expectedWriteOffAllocations: [],
    });
    await callCut(operator.app, "registerPointCut", request(1));
    await expect(callCut(operator.app, "registerPointCut", request(2))).resolves.toMatchObject({
      data: { registered: false, alreadyRegistered: false, intentMismatch: true, existingOperation: { id: "corte_rx-payload-cut", units: 1 } },
    });
    expect(await getDoc(doc(reader, "pointEntries/pe-rx-g")).then((snap) => snap.data()!.consumedQty)).toBe(1);
    expect((await corteDoc("corte_rx-payload-cut"))!.lines).toEqual(request(1).lines);
  });

  it("el reintento de la misma intención responde ya registrado sin volver a consumir", async () => {
    const request = {
      ...base, intentId: "rx-legacy", lines: [{ productId: "p2", markedPriceCents: 10000, soldQty: 1 }],
      expectedSaleAllocations: [{ lineIndex: 0, allocations: [{ entryId: "pe-rx-c", quantity: 1 }] }],
      expectedWriteOffAllocations: [],
    };
    await callCut(operator.app, "registerPointCut", request);
    const res = await callCut(operator.app, "registerPointCut", {
      ...request,
    });
    expect(resData(res)).toMatchObject({ registered: false, alreadyRegistered: true });
    expect(await consumed()).toEqual([4, 1, 4]);
  });
});
