// #599 — comisión decimal exacta y conciliación del detalle de cortes, against
// the REAL rules + auth + functions emulators: the exact commission ($0.25 at
// 58% = $0.15, rounded ONCE over the gross), the server's validation of the
// rate, the editable historic rate of a correction, and the point's suggested
// commission — prospective only, written by the real client adapter under the
// store rules. Hermetic: its own store, point and entries.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { initializeTestEnvironment, type RulesTestEnvironment } from "@firebase/rules-unit-testing";
import { collection, connectFirestoreEmulator, deleteField, doc, getDoc, getDocs, query, setDoc, updateDoc, where } from "firebase/firestore";
import { initializeFirestore, type Firestore } from "firebase/firestore";
import { initializeApp, type FirebaseApp } from "firebase/app";
import { connectAuthEmulator, createUserWithEmailAndPassword, getAuth } from "firebase/auth";
import { connectFunctionsEmulator, getFunctions, httpsCallable } from "firebase/functions";
import { readFileSync } from "node:fs";

const holder = vi.hoisted(() => ({ db: null as unknown }));
vi.mock("./config", () => ({
  getFirebase: () => ({ db: holder.db }),
  isFirebaseConfigured: () => true,
  FIREBASE_EMULATOR_ENABLED: true,
}));

import { PointCommissionRefusal, updatePointCommission } from "./firestoreData";
import { planCorte } from "../../lib/pointOfSale";
import type { PointEntry, PointOfSale } from "../../types";

let env: RulesTestEnvironment;

type Operator = { app: FirebaseApp; uid: string; db: Firestore };

async function emulatedOperator(prefix: string): Promise<Operator> {
  const app = initializeApp(
    { projectId: "store-os-dev", apiKey: "demo-api-key", authDomain: "store-os-dev.firebaseapp.com" },
    `${prefix}-${Date.now()}-${Math.random()}`
  );
  const auth = getAuth(app);
  connectAuthEmulator(auth, `http://${process.env.FIREBASE_AUTH_EMULATOR_HOST ?? "127.0.0.1:9099"}`, { disableWarnings: true });
  const created = await createUserWithEmailAndPassword(auth, `${prefix}-${Date.now()}-${Math.random()}@example.test`, "password123");
  const db = initializeFirestore(app, { experimentalAutoDetectLongPolling: true });
  const [fsHost, fsPort] = (process.env.FIRESTORE_EMULATOR_HOST ?? "127.0.0.1:8080").split(":");
  connectFirestoreEmulator(db, fsHost, Number(fsPort));
  const [fnHost, fnPort] = (process.env.FUNCTIONS_EMULATOR_HOST ?? "127.0.0.1:5001").split(":");
  connectFunctionsEmulator(getFunctions(app, "us-east1"), fnHost, Number(fnPort));
  return { app, uid: created.user.uid, db };
}

const NOW = "2026-12-10T12:00:00.000Z";
const STORE = "comm-store";
const PT = `${STORE}__mostrador`;
const DAY = "2026-12-10";

type CutCall = "registerPointCut" | "correctPointCut" | "registerPointCutPayment";

async function callCut(operator: Operator, name: CutCall, data: Record<string, unknown>) {
  return httpsCallable(getFunctions(operator.app, "us-east1"), name)(data);
}

/** Callable → its plain result; rejections become `{ code, message }`. */
async function outcome(operator: Operator, name: CutCall, data: Record<string, unknown>) {
  try {
    const res = await callCut(operator, name, data);
    return { ok: true as const, data: res.data as Record<string, unknown> };
  } catch (error) {
    const { code, message, customData } = error as { code?: string; message?: string; customData?: unknown };
    return { ok: false as const, code: String(code ?? ""), message: String(message ?? ""), customData };
  }
}

async function register(operator: Operator, intentId: string, commission: Record<string, unknown>, lines: Array<Record<string, unknown>>) {
  let expectedSaleAllocations: ReturnType<typeof planCorte>["saleAllocations"] = [];
  let expectedWriteOffAllocations: ReturnType<typeof planCorte>["writeOffAllocations"] = [];
  await env.withSecurityRulesDisabled(async (ctx) => {
    const snapshot = await getDocs(query(collection(ctx.firestore(), "pointEntries"), where("storeId", "==", STORE)));
    const entries = snapshot.docs.map((entry) => entry.data() as PointEntry).filter((entry) => entry.pointId === PT);
    const planned = planCorte(entries, lines as Parameters<typeof planCorte>[1], [], "0");
    expectedSaleAllocations = planned.saleAllocations;
    expectedWriteOffAllocations = planned.writeOffAllocations;
  });
  return outcome(operator, "registerPointCut", {
    storeId: STORE,
    pointId: PT,
    intentId,
    effectiveDate: DAY,
    ...commission,
    lines,
    writeOffs: [],
    expectedSaleAllocations,
    expectedWriteOffAllocations,
  });
}

const DULCE = { productId: "p-dulce", markedPriceCents: 25 };
const GOMA = { productId: "p-goma", markedPriceCents: 25 };
const BOLSA = { productId: "p-bolsa", markedPriceCents: 10000 };

describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)("#599 comisión exacta, tasa histórica y sugerencia del punto (callables + reglas)", () => {
  let operator: Operator;
  let outsider: Operator;
  let ownerDb: Firestore; // rules-enforced reads as the store owner

  beforeAll(async () => {
    env = await initializeTestEnvironment({
      projectId: "store-os-dev",
      firestore: { rules: readFileSync("firestore.rules", "utf8") },
    });
    operator = await emulatedOperator("comm-op");
    outsider = await emulatedOperator("comm-out");
    const entry = (id: string, productId: string, productName: string, entryDate: string, quantity: number, markedPriceCents: number, unitCostCents: number) => ({
      id, storeId: STORE, pointId: PT, productId, productName, entryDate, quantity, consumedQty: 0,
      markedPriceCents, unitCostCents, createdAt: `${entryDate}T12:00:00.000Z`, updatedAt: NOW,
    });
    await env.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      await setDoc(doc(fs, "users/comm-owner"), { role: "member" });
      await setDoc(doc(fs, `adminStores/${STORE}`), { ownerUid: "comm-owner", memberUids: ["comm-owner", operator.uid] });
      await setDoc(doc(fs, "adminStores/comm-other"), { ownerUid: outsider.uid, memberUids: [outsider.uid] });
      await setDoc(doc(fs, `points/${PT}`), {
        id: PT, storeId: STORE, name: "Mostrador centro", active: true, priceTierId: "t_retail",
        commissionRate: 0.2, createdAt: NOW, updatedAt: NOW,
      } satisfies Partial<PointOfSale>);
      for (const [id, name] of [["p-dulce", "Dulce"], ["p-goma", "Goma"], ["p-bolsa", "Bolsa"]]) {
        await setDoc(doc(fs, `products/${id}`), { id, storeId: STORE, name, variants: [], status: "active" });
      }
      await setDoc(doc(fs, "pointEntries/pe-c599-a"), entry("pe-c599-a", "p-dulce", "Dulce", "2026-12-01", 4, 25, 10));
      await setDoc(doc(fs, "pointEntries/pe-c599-b"), entry("pe-c599-b", "p-goma", "Goma", "2026-12-02", 4, 25, 10));
      await setDoc(doc(fs, "pointEntries/pe-c599-c"), entry("pe-c599-c", "p-dulce", "Dulce", "2026-12-05", 6, 25, 12));
      await setDoc(doc(fs, "pointEntries/pe-c599-big"), entry("pe-c599-big", "p-bolsa", "Bolsa", "2026-12-01", 10, 10000, 5000));
    });
    // The rules harness hands its own Firestore type; the app's SDK drives it.
    ownerDb = env.authenticatedContext("comm-owner").firestore() as unknown as Firestore;
  });
  afterAll(async () => {
    await env?.cleanup();
  });

  const readCorte = async (corteId: string) => (await getDoc(doc(ownerDb, "pointOperations", corteId))).data();
  // The ficha's own read: the store's entries, scoped by storeId like the
  // adapter (the `list` rule reads resource.data.storeId, which Firestore
  // only knows for an equality filter).
  const readEntries = async () =>
    (await getDocs(query(collection(ownerDb, "pointEntries"), where("storeId", "==", STORE)))).docs
      .map((snapshot) => snapshot.data() as PointEntry & { id: string })
      .filter((entry) => entry.pointId === PT)
      .sort((a, b) => a.id.localeCompare(b.id));

  it("la reproducción de #599: $0.25 al 58% registran comisión $0.15 y neto $0.10 (1.24.4 daba $0.14)", async () => {
    const before = await readEntries();
    const preview = planCorte(before, [{ ...DULCE, soldQty: 1 }], [], "0.58");
    const res = await register(operator, "c599-25", { commissionRate: 0.58, commissionRateDecimal: "0.58" }, [{ ...DULCE, soldQty: 1 }]);
    expect(res.ok, JSON.stringify(res)).toBe(true);
    if (!res.ok) return;
    // What the operator previewed on the client is exactly what the server registered.
    expect(res.data.totals).toEqual(preview.totals);
    expect(res.data.totals).toMatchObject({ grossSaleCents: 25, commissionCents: 15, netCents: 10, soldCostCents: 10, resultCents: 0 });
    const corte = await readCorte("corte_c599-25");
    expect(corte).toMatchObject({ kind: "corte", status: "pendiente_de_cobro", commissionRate: 0.58, commissionRateDecimal: "0.58" });
    expect(corte?.totals).toMatchObject({ commissionCents: 15, netCents: 10 });
  });

  it("una tasa histórica guardada sólo como número se lee como su decimal exacto: 0.58 → 15", async () => {
    const res = await register(operator, "c599-25-number", { commissionRate: 0.58 }, [{ ...DULCE, soldQty: 1 }]);
    expect(res.ok ? res.data.totals : res).toMatchObject({ grossSaleCents: 25, commissionCents: 15, netCents: 10 });
  });

  it("se redondea UNA vez sobre el bruto: dos piezas de 25¢ al 58% dan 29¢ (no 15 + 15 por línea)", async () => {
    const res = await register(operator, "c599-two", { commissionRate: 0.58, commissionRateDecimal: "0.58" }, [
      { ...DULCE, soldQty: 1 },
      { ...GOMA, soldQty: 1 },
    ]);
    expect(res.ok ? res.data.totals : res).toMatchObject({ grossSaleCents: 50, commissionCents: 29, netCents: 21 });
  });

  it("la evidencia por lote queda guardada: cinco Dulce toman lo que queda del lote viejo y siguen por el siguiente", async () => {
    const res = await register(operator, "c599-lots", { commissionRate: 0.2, commissionRateDecimal: "0.20" }, [{ ...DULCE, soldQty: 5 }]);
    expect(res.ok).toBe(true);
    const corte = await readCorte("corte_c599-lots");
    // Lot a had 4, 3 already sold → 1 left; the other 4 come from lot c (cost 12¢).
    expect(corte?.saleAllocations).toEqual([
      { lineIndex: 0, allocations: [{ entryId: "pe-c599-a", quantity: 1 }, { entryId: "pe-c599-c", quantity: 4 }] },
    ]);
    expect(corte?.totals).toMatchObject({ grossSaleCents: 125, commissionCents: 25, netCents: 100, soldCostCents: 58, resultCents: 42 });
  });

  it("0% es una comisión válida: el neto es la venta completa", async () => {
    const res = await register(operator, "c599-zero", { commissionRate: 0, commissionRateDecimal: "0.00" }, [{ ...GOMA, soldQty: 1 }]);
    expect(res.ok ? res.data.totals : res).toMatchObject({ grossSaleCents: 25, commissionCents: 0, netCents: 25 });
    expect(await readCorte("corte_c599-zero")).toMatchObject({ commissionRate: 0, commissionRateDecimal: "0.00", status: "pendiente_de_cobro" });
  });

  it("una tasa fuera de 0 a 100 se rechaza y no escribe nada", async () => {
    const entriesBefore = JSON.stringify(await readEntries());
    for (const [index, bad] of [
      { commissionRate: 1.2 },
      { commissionRate: -0.1 },
      { commissionRate: 1.01, commissionRateDecimal: "1.01" },
      { commissionRate: "0.5" },
    ].entries()) {
      const res = await register(operator, `c599-bad-${index}`, bad, [{ ...DULCE, soldQty: 1 }]);
      expect(res.ok, JSON.stringify(bad)).toBe(false);
      if (res.ok) continue;
      expect(res.code).toBe("functions/invalid-argument");
      expect(res.message).toMatch(/comisión/i);
      expect((await getDoc(doc(ownerDb, "pointOperations", `corte_c599-bad-${index}`))).exists()).toBe(false);
    }
    // NaN ni siquiera viaja: el SDK del cliente lo rechaza antes de llamar.
    const nan = await register(operator, "c599-bad-nan", { commissionRate: Number.NaN }, [{ ...DULCE, soldQty: 1 }]);
    expect(nan.ok).toBe(false);
    expect(nan.code).not.toBe("functions/invalid-argument");
    expect(nan.message).toMatch(/NaN/);
    expect((await getDoc(doc(ownerDb, "pointOperations", "corte_c599-bad-nan"))).exists()).toBe(false);
    expect(JSON.stringify(await readEntries())).toBe(entriesBefore);
  });

  it("un texto decimal que no dice lo mismo que la tasa se rechaza y no escribe nada", async () => {
    const entriesBefore = JSON.stringify(await readEntries());
    for (const [index, bad] of [
      { commissionRate: 0.58, commissionRateDecimal: "0.59" },
      { commissionRate: 0.2, commissionRateDecimal: "58%" },
      { commissionRate: 0.2, commissionRateDecimal: "1.5" },
      { commissionRate: 0.2, commissionRateDecimal: "" },
    ].entries()) {
      const res = await register(operator, `c599-mismatch-${index}`, bad, [{ ...DULCE, soldQty: 1 }]);
      expect(res.ok, JSON.stringify(bad)).toBe(false);
      if (res.ok) continue;
      expect(res.code).toBe("functions/invalid-argument");
      expect(res.message).toMatch(/porcentaje/i);
      expect((await getDoc(doc(ownerDb, "pointOperations", `corte_c599-mismatch-${index}`))).exists()).toBe(false);
    }
    expect(JSON.stringify(await readEntries())).toBe(entriesBefore);
  });

  it("una operadora ajena a la tienda no puede registrar con ninguna tasa", async () => {
    const res = await register(outsider, "c599-outsider", { commissionRate: 0.58, commissionRateDecimal: "0.58" }, [{ ...DULCE, soldQty: 1 }]);
    expect(res.ok).toBe(false);
    expect(res.code).toBe("functions/permission-denied");
  });

  // ── The point's suggested commission: prospective only, under the real rules ──
  it("la operadora guarda la comisión sugerida del punto; el corte pasado conserva su tasa y sus importes", async () => {
    const registered = await register(operator, "c599-big", { commissionRate: 0.2, commissionRateDecimal: "0.20" }, [{ ...BOLSA, soldQty: 3 }]);
    expect(registered.ok ? registered.data.totals : registered).toMatchObject({ grossSaleCents: 30000, commissionCents: 6000, netCents: 24000 });
    const before = (await getDoc(doc(ownerDb, "pointOperations", "corte_c599-big"))).data();

    // The REAL client adapter (a transaction under the store rules), as the ficha calls it.
    holder.db = operator.db;
    await expect(updatePointCommission(
      { id: PT, storeId: STORE, commissionRate: 0.2, commissionRateDecimal: undefined },
      { rate: 0.58, decimal: "0.58" }
    )).resolves.toMatchObject({ id: PT, name: "Mostrador centro", active: true, commissionRate: 0.58, commissionRateDecimal: "0.58" });
    const point = (await getDoc(doc(ownerDb, "points", PT))).data();
    expect(point).toMatchObject({ commissionRate: 0.58, commissionRateDecimal: "0.58", name: "Mostrador centro", active: true, priceTierId: "t_retail" });

    // Prospective only: the registered corte is byte-for-byte the same.
    expect((await getDoc(doc(ownerDb, "pointOperations", "corte_c599-big"))).data()).toEqual(before);
  });

  it("corregir sin tocar la tasa conserva la del corte — no la sugerencia nueva del punto", async () => {
    const res = await outcome(operator, "correctPointCut", {
      storeId: STORE, pointId: PT, corteId: "corte_c599-big", intentId: "c599-keep", motive: "Eran 2 piezas, no 3",
      lines: [{ ...BOLSA, soldQty: 2 }], writeOffs: [],
    });
    expect(res.ok ? res.data.totals : res).toMatchObject({ grossSaleCents: 20000, commissionCents: 4000, netCents: 16000 });
    const replacement = await readCorte("corte_corr_c599-keep");
    expect(replacement).toMatchObject({ kind: "corte", status: "pendiente_de_cobro", commissionRate: 0.2, commissionRateDecimal: "0.20", replacesCorteId: "corte_c599-big" });
    expect(await readCorte("corte_c599-big")).toMatchObject({ status: "anulado", replacedByCorteId: "corte_corr_c599-keep", commissionRate: 0.2, totals: { netCents: 24000 } });
  });

  it("la tasa histórica de un corte es editable: la corrección puede fijar otra y el original conserva la suya", async () => {
    const correction = {
      storeId: STORE, pointId: PT, corteId: "corte_corr_c599-keep", intentId: "c599-new-rate", motive: "Comisión acordada al 58",
      observations: "La nota acompaña al corte de reemplazo",
      commissionRate: 0.58, commissionRateDecimal: "0.58",
      lines: [{ ...BOLSA, soldQty: 2 }], writeOffs: [],
    };
    const res = await outcome(operator, "correctPointCut", correction);
    expect(res.ok ? res.data.totals : res).toMatchObject({ grossSaleCents: 20000, commissionCents: 11600, netCents: 8400 });
    const replacement = await readCorte("corte_corr_c599-new-rate");
    expect(replacement).toMatchObject({ status: "pendiente_de_cobro", commissionRate: 0.58, commissionRateDecimal: "0.58", observations: correction.observations, replacesCorteId: "corte_corr_c599-keep" });
    await env.withSecurityRulesDisabled(async (ctx) => {
      await updateDoc(doc(ctx.firestore(), "pointOperations/corr_c599-new-rate"), { intentPayload: deleteField() });
    });
    expect(await outcome(operator, "correctPointCut", correction)).toMatchObject({
      ok: true,
      data: { corrected: false, alreadyApplied: true, corteId: "corte_corr_c599-new-rate" },
    });
    expect(await outcome(operator, "correctPointCut", { ...correction, observations: "Una nota distinta" })).toMatchObject({
      ok: false,
      code: "functions/already-exists",
    });
    // The corte it replaced keeps the rate it had; its history stays consultable.
    expect(await readCorte("corte_corr_c599-keep")).toMatchObject({ status: "anulado", replacedByCorteId: "corte_corr_c599-new-rate", commissionRate: 0.2, totals: { commissionCents: 4000, netCents: 16000 } });
  });

  it("corregir a 0% es válido: la comisión desaparece y el neto es la venta completa", async () => {
    const res = await outcome(operator, "correctPointCut", {
      storeId: STORE, pointId: PT, corteId: "corte_corr_c599-new-rate", intentId: "c599-rate-zero", motive: "Sin comisión este mes",
      commissionRate: 0, commissionRateDecimal: "0.00",
      lines: [{ ...BOLSA, soldQty: 2 }], writeOffs: [],
    });
    expect(res.ok ? res.data.totals : res).toMatchObject({ grossSaleCents: 20000, commissionCents: 0, netCents: 20000 });
    expect(await readCorte("corte_corr_c599-rate-zero")).toMatchObject({ commissionRate: 0, commissionRateDecimal: "0.00", status: "pendiente_de_cobro" });
  });

  it("una tasa inválida en la corrección se rechaza y no cambia nada", async () => {
    const latest = await readCorte("corte_corr_c599-rate-zero");
    const entriesBefore = JSON.stringify(await readEntries());
    for (const [index, bad] of [
      { commissionRate: 1.5 },
      { commissionRate: 0.58, commissionRateDecimal: "0.59" },
      { commissionRate: -1, commissionRateDecimal: "-1" },
    ].entries()) {
      const res = await outcome(operator, "correctPointCut", {
        storeId: STORE, pointId: PT, corteId: "corte_corr_c599-rate-zero", intentId: `c599-corr-bad-${index}`, motive: "Prueba",
        ...bad, lines: [{ ...BOLSA, soldQty: 2 }], writeOffs: [],
      });
      expect(res.ok, JSON.stringify(bad)).toBe(false);
      if (res.ok) continue;
      expect(res.code).toBe("functions/invalid-argument");
      expect((await getDoc(doc(ownerDb, "pointOperations", `corte_corr_c599-corr-bad-${index}`))).exists()).toBe(false);
    }
    expect(await readCorte("corte_corr_c599-rate-zero")).toEqual(latest);
    expect(JSON.stringify(await readEntries())).toBe(entriesBefore);
  });

  it("si otra sesión cambió la comisión del punto, el guardado se rechaza en vez de sobrescribirla", async () => {
    holder.db = operator.db;
    // The dialog opened on the OLD suggestion (0.2) while the stored one is already 0.58.
    await expect(updatePointCommission(
      { id: PT, storeId: STORE, commissionRate: 0.2, commissionRateDecimal: undefined },
      { rate: 0.15, decimal: "0.15" }
    )).rejects.toBeInstanceOf(PointCommissionRefusal);
    expect((await getDoc(doc(ownerDb, "points", PT))).data()).toMatchObject({ commissionRate: 0.58, commissionRateDecimal: "0.58" });
  });

  // #599 (hallazgo Moderado): the adapter's optimistic check compares the
  // EXACT decimal — the same helper as «Guardar» (sameCommissionRate) — never
  // the binary number nor the raw text.
  it("#599 (Moderado): el control optimista compara el decimal exacto — «0.580» guardado no es un cambio ajeno; otro decimal sí", async () => {
    holder.db = operator.db;
    // The stored suggestion now spells the same exact value with a trailing zero.
    await setDoc(doc(ownerDb, "points", PT), { commissionRate: 0.58, commissionRateDecimal: "0.580" }, { merge: true });
    // A dialog that opened on "0.58" is not stale: the save proceeds.
    await expect(updatePointCommission(
      { id: PT, storeId: STORE, commissionRate: 0.58, commissionRateDecimal: "0.58" },
      { rate: 0.58, decimal: "0.57999999999999999999" }
    )).resolves.toMatchObject({ commissionRate: 0.58, commissionRateDecimal: "0.57999999999999999999" });
    expect((await getDoc(doc(ownerDb, "points", PT))).data()).toMatchObject({ commissionRate: 0.58, commissionRateDecimal: "0.57999999999999999999" });
    // Now the stored value IS another exact decimal (the same float): a dialog
    // that still opened on "0.58" is refused instead of overwriting it.
    await expect(updatePointCommission(
      { id: PT, storeId: STORE, commissionRate: 0.58, commissionRateDecimal: "0.58" },
      { rate: 0.15, decimal: "0.15" }
    )).rejects.toBeInstanceOf(PointCommissionRefusal);
    expect((await getDoc(doc(ownerDb, "points", PT))).data()).toMatchObject({ commissionRate: 0.58, commissionRateDecimal: "0.57999999999999999999" });
    // Leave the suggestion as the following cases expect it.
    await updatePointCommission(
      { id: PT, storeId: STORE, commissionRate: 0.58, commissionRateDecimal: "0.57999999999999999999" },
      { rate: 0.58, decimal: "0.58" }
    );
    expect((await getDoc(doc(ownerDb, "points", PT))).data()).toMatchObject({ commissionRate: 0.58, commissionRateDecimal: "0.58" });
  });

  it("una operadora ajena a la tienda no puede guardar la comisión del punto (reglas)", async () => {
    holder.db = outsider.db;
    await expect(updatePointCommission(
      { id: PT, storeId: STORE, commissionRate: 0.58, commissionRateDecimal: "0.58" },
      { rate: 0.15, decimal: "0.15" }
    )).rejects.toMatchObject({ code: "permission-denied" });
    expect((await getDoc(doc(ownerDb, "points", PT))).data()).toMatchObject({ commissionRate: 0.58, commissionRateDecimal: "0.58" });
  });

  it("un punto de otra tienda o inexistente se rechaza con el motivo", async () => {
    holder.db = operator.db;
    await expect(updatePointCommission(
      { id: PT, storeId: "comm-other", commissionRate: 0.58, commissionRateDecimal: "0.58" },
      { rate: 0.15, decimal: "0.15" }
    )).rejects.toBeInstanceOf(PointCommissionRefusal);
    await expect(updatePointCommission(
      { id: "comm-store__fantasma", storeId: STORE, commissionRate: 0.2, commissionRateDecimal: undefined },
      { rate: 0.15, decimal: "0.15" }
    )).rejects.toBeInstanceOf(PointCommissionRefusal);
    expect((await getDoc(doc(ownerDb, "points", PT))).data()).toMatchObject({ commissionRate: 0.58, commissionRateDecimal: "0.58" });
  });

  it("cero es una comisión sugerida válida y el corte siguiente la sugiere sin tocar los anteriores", async () => {
    holder.db = operator.db;
    await updatePointCommission(
      { id: PT, storeId: STORE, commissionRate: 0.58, commissionRateDecimal: "0.58" },
      { rate: 0, decimal: "0.00" }
    );
    expect((await getDoc(doc(ownerDb, "points", PT))).data()).toMatchObject({ commissionRate: 0, commissionRateDecimal: "0.00" });
    expect(await readCorte("corte_c599-big")).toMatchObject({ commissionRate: 0.2, totals: { commissionCents: 6000, netCents: 24000 } });
  });

  // #599 (Moderado): the exact-decimal comparison must not close two paths the
  // raw comparison left open — a historic point that never had a suggestion
  // receives its first one, and an unreadable stored one stays repairable.
  it("#599: un punto sin sugerencia recibe la primera y una sugerencia ilegible se puede corregir — ninguno cuenta como cambio ajeno de sí mismo", async () => {
    const sinSugerencia = `${STORE}__vitrina`;
    const ilegible = `${STORE}__bodega`;
    await env.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      await setDoc(doc(fs, "points", sinSugerencia), { id: sinSugerencia, storeId: STORE, name: "Vitrina", active: true, priceTierId: "t_retail", createdAt: NOW, updatedAt: NOW });
      await setDoc(doc(fs, "points", ilegible), { id: ilegible, storeId: STORE, name: "Bodega", active: true, priceTierId: "t_retail", commissionRate: 0.2, commissionRateDecimal: "veinte", createdAt: NOW, updatedAt: NOW });
    });
    holder.db = operator.db;
    // The dialog opened on a point without suggestion: nothing changed meanwhile.
    await expect(updatePointCommission(
      { id: sinSugerencia, storeId: STORE, commissionRate: undefined, commissionRateDecimal: undefined },
      { rate: 0.15, decimal: "0.15" }
    )).resolves.toMatchObject({ id: sinSugerencia, commissionRate: 0.15, commissionRateDecimal: "0.15" });
    expect((await getDoc(doc(ownerDb, "points", sinSugerencia))).data()).toMatchObject({ commissionRate: 0.15, commissionRateDecimal: "0.15" });
    // An unreadable stored text is "the same" as itself: the operator can fix it.
    await expect(updatePointCommission(
      { id: ilegible, storeId: STORE, commissionRate: 0.2, commissionRateDecimal: "veinte" },
      { rate: 0.2, decimal: "0.20" }
    )).resolves.toMatchObject({ id: ilegible, commissionRate: 0.2, commissionRateDecimal: "0.20" });
    expect((await getDoc(doc(ownerDb, "points", ilegible))).data()).toMatchObject({ commissionRate: 0.2, commissionRateDecimal: "0.20" });
  });

  it("el callable multiplica por el TEXTO decimal y no por el número: 0.58 con «0.579999999999999999» da 14¢ al registrar y 72¢ al corregir", async () => {
    // #599 (Moderado): both rates are the same float; the operator confirmed the text.
    await env.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      await setDoc(doc(fs, "pointEntries/pe-c599-exact"), {
        id: "pe-c599-exact", storeId: STORE, pointId: PT, productId: "p-fiera", productName: "Fiera", entryDate: "2026-12-09",
        quantity: 6, consumedQty: 0, markedPriceCents: 25, unitCostCents: 10, createdAt: "2026-12-09T12:00:00.000Z", updatedAt: NOW,
      } satisfies PointEntry);
      await setDoc(doc(fs, "products/p-fiera"), { id: "p-fiera", storeId: STORE, name: "Fiera", variants: [], status: "active" });
    });
    const FIERA = { productId: "p-fiera", markedPriceCents: 25 };
    const res = await register(operator, "c599-decimal-text", { commissionRate: 0.58, commissionRateDecimal: "0.579999999999999999" }, [{ ...FIERA, soldQty: 1 }]);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    // 25 × 0.579999999999999999 = 14.4999… → 14 (the number 0.58 would give 15).
    expect(res.data.totals).toMatchObject({ grossSaleCents: 25, commissionCents: 14, netCents: 11 });
    expect(await readCorte("corte_c599-decimal-text")).toMatchObject({ commissionRate: 0.58, commissionRateDecimal: "0.579999999999999999" });
    // The correction keeps multiplying by the stored TEXT: 125 × 0.579999999999999999 = 72.49… → 72 (0.58 would give 73).
    const fixed = await outcome(operator, "correctPointCut", {
      storeId: STORE, pointId: PT, corteId: "corte_c599-decimal-text", intentId: "c599-decimal-text-fix", motive: "Eran cinco",
      lines: [{ ...FIERA, soldQty: 5 }], writeOffs: [],
    });
    expect(fixed.ok).toBe(true);
    if (!fixed.ok) return;
    expect(fixed.data.totals).toMatchObject({ grossSaleCents: 125, commissionCents: 72, netCents: 53 });
  });
});
