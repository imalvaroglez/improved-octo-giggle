import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { initializeTestEnvironment, type RulesTestEnvironment, type RulesTestContext } from "@firebase/rules-unit-testing";
import { collection, deleteDoc, doc, getDoc, getDocs, setDoc, updateDoc } from "firebase/firestore";
import { readFileSync } from "node:fs";

import { createPointTx, renamePointTx } from "./firestoreData";

const runtime = vi.hoisted(() => ({ db: null as ReturnType<RulesTestContext["firestore"]> | null }));
vi.mock("./config", async (importOriginal) => ({
  ...await importOriginal<typeof import("./config")>(),
  getFirebase: () => ({ db: runtime.db }),
}));

// #524 — Firestore model of physical points of sale, first cut: `points` is a
// private config entity scoped by store membership (categories idiom);
// `pointEntries`/`pointOperations` are AUDITABLE EVIDENCE — readable by the
// store's members, never writable by any client (the authenticated callable
// owns every write inside its transaction).

let env: RulesTestEnvironment;

describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)("#524 puntos de venta (reglas)", () => {
  beforeAll(async () => {
    env = await initializeTestEnvironment({
      projectId: "store-os-dev",
      firestore: { rules: readFileSync("firestore.rules", "utf-8") },
    });
    await env.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      await setDoc(doc(fs, "users/pt-owner"), { role: "member" });
      await setDoc(doc(fs, "users/pt-other"), { role: "member" });
      await setDoc(doc(fs, "adminStores/pt-store"), { ownerUid: "pt-owner", memberUids: ["pt-owner"] });
      await setDoc(doc(fs, "points/pt-store__mostrador"), {
        id: "pt-store__mostrador",
        storeId: "pt-store",
        name: "Mostrador centro",
        active: true,
        createdAt: "2026-11-21T00:00:00.000Z",
        updatedAt: "2026-11-21T00:00:00.000Z",
      });
      await setDoc(doc(fs, "pointEntries/pe1"), {
        id: "pe1",
        storeId: "pt-store",
        pointId: "pt-store__mostrador",
        productId: "p1",
        productName: "Perfume",
        entryDate: "2026-11-21",
        quantity: 2,
        consumedQty: 0,
        markedPriceCents: 95000,
        unitCostCents: 40000,
        originOrderId: "o1",
        createdAt: "2026-11-21T00:00:00.000Z",
        updatedAt: "2026-11-21T00:00:00.000Z",
      });
      await setDoc(doc(fs, "pointOperations/pop1"), {
        id: "pop1",
        storeId: "pt-store",
        pointId: "pt-store__mostrador",
        kind: "first_surtido",
        intentionId: "int-1",
        confirmedBy: "pt-owner",
        confirmedAt: "2026-11-21T00:00:00.000Z",
      });
      await setDoc(doc(fs, "pointOperations/cut1"), {
        id: "cut1", storeId: "pt-store", pointId: "pt-store__mostrador", kind: "corte",
        status: "pendiente_de_cobro", effectiveDate: "2026-11-21",
        totals: { grossSaleCents: 95000, commissionCents: 0, netCents: 95000 },
      });
      await setDoc(doc(fs, "products/p1"), { storeId: "pt-store", name: "Perfume", quantityOnHand: 3 });
      await setDoc(doc(fs, "pointExhibitors/pex1"), {
        id: "pex1",
        storeId: "pt-store",
        pointId: "pt-store__mostrador",
        deliveryId: "pex-int-1",
        lineIndex: 0,
        name: "Tabla plegable",
        deliveredAt: "2026-11-21",
        opening: true,
        unitCostCents: 10400,
        deliveredBy: "pt-owner",
        createdAt: "2026-11-21T00:00:00.000Z",
      });
    });
  });
  afterAll(async () => {
    await env?.cleanup();
  });

  it("un miembro de la tienda lee el punto, sus entradas y sus operaciones", async () => {
    const owner = env.authenticatedContext("pt-owner").firestore();
    expect((await getDoc(doc(owner, "points/pt-store__mostrador"))).exists()).toBe(true);
    expect((await getDoc(doc(owner, "pointEntries/pe1"))).exists()).toBe(true);
    expect((await getDoc(doc(owner, "pointOperations/pop1"))).exists()).toBe(true);
    expect((await getDoc(doc(owner, "pointExhibitors/pex1"))).exists()).toBe(true);
  });

  it("un miembro de OTRA tienda no lee ni lista puntos, entradas ni operaciones ajenas", async () => {
    const foreign = env.authenticatedContext("pt-other").firestore();
    await expect(getDoc(doc(foreign, "points/pt-store__mostrador"))).rejects.toThrow();
    await expect(getDoc(doc(foreign, "pointEntries/pe1"))).rejects.toThrow();
    await expect(getDoc(doc(foreign, "pointOperations/pop1"))).rejects.toThrow();
    await expect(getDocs(collection(foreign, "pointEntries"))).rejects.toThrow();
    await expect(getDoc(doc(foreign, "pointExhibitors/pex1"))).rejects.toThrow();
    await expect(getDocs(collection(foreign, "pointExhibitors"))).rejects.toThrow();
  });

  it("nadie escribe la evidencia del punto desde el cliente (sólo el callable)", async () => {
    const owner = env.authenticatedContext("pt-owner").firestore();
    await expect(setDoc(doc(owner, "pointEntries/pe2"), {
      id: "pe2", storeId: "pt-store", pointId: "pt-store__mostrador", productId: "p2",
      productName: "X", entryDate: "2026-11-21", quantity: 1, consumedQty: 0, markedPriceCents: 100,
    })).rejects.toThrow();
    await expect(updateDoc(doc(owner, "pointEntries/pe1"), { consumedQty: 1 })).rejects.toThrow();
    await expect(deleteDoc(doc(owner, "pointEntries/pe1"))).rejects.toThrow();
    await expect(setDoc(doc(owner, "pointOperations/pop2"), {
      id: "pop2", storeId: "pt-store", pointId: "pt-store__mostrador", kind: "first_surtido",
    })).rejects.toThrow();
    await expect(updateDoc(doc(owner, "pointOperations/pop1"), { kind: "corte" })).rejects.toThrow();
    await expect(deleteDoc(doc(owner, "pointOperations/pop1"))).rejects.toThrow();
    // Exhibidores: entrega, confirmación de costo y retiro también son solo
    // del callable — ni crear, ni editar costo, ni marcar retiro.
    await expect(setDoc(doc(owner, "pointExhibitors/pex2"), {
      id: "pex2", storeId: "pt-store", pointId: "pt-store__mostrador", deliveryId: "x",
      lineIndex: 0, name: "Barral", deliveredAt: "2026-11-21", opening: false,
      deliveredBy: "pt-owner", createdAt: "2026-11-21T00:00:00.000Z",
    })).rejects.toThrow();
    await expect(updateDoc(doc(owner, "pointExhibitors/pex1"), { unitCostCents: 1 })).rejects.toThrow();
    await expect(updateDoc(doc(owner, "pointExhibitors/pex1"), { withdrawnAt: "2026-11-22" })).rejects.toThrow();
    await expect(deleteDoc(doc(owner, "pointExhibitors/pex1"))).rejects.toThrow();
  });

  it("el punto es configuración de la tienda: el dueño lo crea/edita, el ajeno no; nadie lo borra", async () => {
    const owner = env.authenticatedContext("pt-owner").firestore();
    await expect(setDoc(doc(owner, "points/pt-store__vitrina"), {
      id: "pt-store__vitrina", storeId: "pt-store", name: "Vitrina plaza", active: true,
      createdAt: "2026-11-21T00:00:00.000Z", updatedAt: "2026-11-21T00:00:00.000Z",
    })).resolves.toBeUndefined();
    // #524 review: the REAL client path (saveEntity) keeps ids OUT of the
    // body — the doc path alone carries the identity.
    await expect(setDoc(doc(owner, "points/pt-store__mostrador2"), {
      storeId: "pt-store", name: "Mostrador 2", active: true,
      createdAt: "2026-11-21T00:00:00.000Z", updatedAt: "2026-11-21T00:00:00.000Z",
    })).resolves.toBeUndefined();
    await expect(updateDoc(doc(owner, "points/pt-store__mostrador"), { name: "Mostrador centro 2" })).resolves.toBeUndefined();
    await expect(deleteDoc(doc(owner, "points/pt-store__mostrador"))).rejects.toThrow();

    const foreign = env.authenticatedContext("pt-other").firestore();
    await expect(setDoc(doc(foreign, "points/pt-store__intruso"), {
      id: "pt-store__intruso", storeId: "pt-store", name: "Intruso", active: true,
    })).rejects.toThrow();
    await expect(updateDoc(doc(foreign, "points/pt-store__mostrador"), { name: "Ajeno" })).rejects.toThrow();
  });

  it("reintentar un alta confirmada no reemplaza la configuración más reciente", async () => {
    const owner = env.authenticatedContext("pt-owner").firestore();
    runtime.db = owner;
    const original = { id: `pt-store__${crypto.randomUUID()}`, storeId: "pt-store", active: true, name: "Mesa del fondo",
      commissionRate: 0.2, createdAt: "2026-11-21T00:00:00Z", updatedAt: "2026-11-21T00:00:00Z" };
    const ref = doc(owner, "points", original.id);
    expect(await createPointTx(original)).toEqual(original);
    await updateDoc(ref, { commissionRate: 0 });
    expect(await createPointTx(original)).toMatchObject({ id: original.id, commissionRate: 0 });
    expect((await getDoc(ref)).data()).toMatchObject({ name: original.name, commissionRate: 0 });
  });

  it("renombrar escribe el nombre sin alterar configuración reciente ni evidencia", async () => {
    const owner = env.authenticatedContext("pt-owner").firestore();
    runtime.db = owner;
    const point = doc(owner, "points/pt-store__mostrador");
    const evidence = ["pointEntries/pe1", "pointOperations/pop1", "pointOperations/cut1", "pointExhibitors/pex1", "products/p1"]
      .map((path) => doc(owner, path));
    const originalEvidence = await Promise.all(evidence.map(async (ref) => (await getDoc(ref)).data()));
    await updateDoc(point, { name: "Nombre anterior", commissionRate: 0, priceTierId: "t_new" });

    const input = { storeId: "pt-store", pointId: point.id, expectedName: "Nombre anterior", name: "Nombre nuevo" };
    const renamed = await renamePointTx(input);
    expect(renamed).toMatchObject({ id: point.id, name: "Nombre nuevo", commissionRate: 0, priceTierId: "t_new" });
    expect((await getDoc(point)).data()).toMatchObject({ name: "Nombre nuevo", commissionRate: 0, priceTierId: "t_new" });
    expect(await renamePointTx(input)).toEqual(renamed);
    expect(await renamePointTx({ ...input, name: "Otra edición" })).toBeNull();
    expect(await Promise.all(evidence.map(async (ref) => (await getDoc(ref)).data()))).toEqual(originalEvidence);
  });

  it("dos sesiones que corrigen el mismo nombre solo pueden guardar una edición", async () => {
    const first = env.authenticatedContext("pt-owner").firestore();
    const second = env.authenticatedContext("pt-owner").firestore();
    const point = doc(first, "points/pt-store__rename-race");
    await setDoc(point, { storeId: "pt-store", name: "Ubicación inicial", active: true, commissionRate: 0.15 });
    const input = { storeId: "pt-store", pointId: point.id, expectedName: "Ubicación inicial" };
    runtime.db = first;
    const a = renamePointTx({ ...input, name: "Vitrina norte" });
    runtime.db = second;
    const b = renamePointTx({ ...input, name: "Vitrina sur" });

    const results = await Promise.all([a, b]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect((await getDoc(point)).data()).toMatchObject({
      name: results.find(Boolean)?.name, active: true, commissionRate: 0.15,
    });
  });

  it("el renombre rechaza tiendas ajenas y puntos desactivados", async () => {
    const input = { storeId: "pt-store", pointId: "pt-store__vitrina", expectedName: "Vitrina plaza", name: "Otro nombre" };
    runtime.db = env.authenticatedContext("pt-other").firestore();
    await expect(renamePointTx(input)).rejects.toThrow();

    const owner = env.authenticatedContext("pt-owner").firestore();
    runtime.db = owner;
    const point = doc(owner, "points/pt-store__vitrina");
    await updateDoc(point, { active: false });
    await expect(renamePointTx(input)).rejects.toThrow(/punto activo/i);
    expect((await getDoc(point)).data()).toMatchObject({ name: "Vitrina plaza", active: false });
  });

  it("sin sesión no hay lecturas de puntos ni evidencia", async () => {
    const anon = env.unauthenticatedContext().firestore();
    await expect(getDoc(doc(anon, "points/pt-store__mostrador"))).rejects.toThrow();
    await expect(getDoc(doc(anon, "pointEntries/pe1"))).rejects.toThrow();
    await expect(getDoc(doc(anon, "pointExhibitors/pex1"))).rejects.toThrow();
  });
});
