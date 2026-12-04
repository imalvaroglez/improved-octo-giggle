import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { initializeTestEnvironment, type RulesTestEnvironment } from "@firebase/rules-unit-testing";
import { collection, deleteDoc, doc, getDoc, getDocs, query, setDoc, updateDoc, where } from "firebase/firestore";
import { readFileSync } from "node:fs";

import { initializeApp, type FirebaseApp } from "firebase/app";
import { connectAuthEmulator, createUserWithEmailAndPassword, getAuth } from "firebase/auth";
import { connectFunctionsEmulator, getFunctions, httpsCallable } from "firebase/functions";
import type { PointOfSale } from "../../types";
import type { PointRename } from "./pointFunctions";

async function operatorApp(): Promise<{ app: FirebaseApp; uid: string }> {
  const id = crypto.randomUUID();
  const app = initializeApp({ projectId: "store-os-dev", apiKey: "demo-api-key" }, id);
  const auth = getAuth(app);
  connectAuthEmulator(auth, `http://${process.env.FIREBASE_AUTH_EMULATOR_HOST ?? "127.0.0.1:9099"}`, { disableWarnings: true });
  const user = await createUserWithEmailAndPassword(auth, `${id}@example.test`, "password123");
  const [host, port] = (process.env.FUNCTIONS_EMULATOR_HOST ?? "127.0.0.1:5001").split(":");
  connectFunctionsEmulator(getFunctions(app, "us-east1"), host, Number(port));
  return { app, uid: user.user.uid };
}

async function saveIdentity(app: FirebaseApp, input: Record<string, unknown>): Promise<PointOfSale | null> {
  const fns = getFunctions(app, "us-east1");
  return (await httpsCallable<Record<string, unknown>, PointOfSale | null>(fns, "savePointIdentity")(input)).data;
}

// #524 — Firestore model of physical points of sale, first cut: `points` is a
// private config entity scoped by store membership (categories idiom);
// `pointEntries`/`pointOperations` are AUDITABLE EVIDENCE — readable by the
// store's members, never writable by any client (the authenticated callable
// owns every write inside its transaction).

let env: RulesTestEnvironment;

describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST || !process.env.FIREBASE_AUTH_EMULATOR_HOST)("#591 identidad y reglas de puntos de venta", () => {
  let operator: Awaited<ReturnType<typeof operatorApp>>;
  let colleague: Awaited<ReturnType<typeof operatorApp>>;
  let outsider: Awaited<ReturnType<typeof operatorApp>>;

  function createPointTx(point: { id: string; storeId: string; name: string }, app = operator.app) {
    return saveIdentity(app, { action: "create", storeId: point.storeId, pointId: point.id, name: point.name });
  }

  function renamePointTx(input: PointRename, app = operator.app) {
    return saveIdentity(app, { action: "rename", ...input });
  }
  beforeAll(async () => {
    env = await initializeTestEnvironment({
      projectId: "store-os-dev",
      firestore: { rules: readFileSync("firestore.rules", "utf-8") },
    });
    [operator, colleague, outsider] = await Promise.all([operatorApp(), operatorApp(), operatorApp()]);
    await env.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      await setDoc(doc(fs, "users/pt-owner"), { role: "member" });
      await setDoc(doc(fs, "users/pt-other"), { role: "member" });
      await setDoc(doc(fs, "adminStores/pt-store"), { ownerUid: "pt-owner", memberUids: ["pt-owner", operator.uid, colleague.uid] });
      await setDoc(doc(fs, "adminStores/pt-foreign"), { ownerUid: outsider.uid, memberUids: [outsider.uid] });
      await setDoc(doc(fs, "points/pt-store__vitrina"), { storeId: "pt-store", name: "Vitrina plaza", active: true });
      await setDoc(doc(fs, "points/pt-store__rename-race"), { storeId: "pt-store", name: "Ubicación inicial", active: true, commissionRate: 0.15 });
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

  it("Firestore permite cambiar la configuración pero reserva el nombre y la activación al servidor", async () => {
    const owner = env.authenticatedContext("pt-owner").firestore();
    const ref = doc(owner, "points/pt-store__mostrador");
    await expect(setDoc(doc(owner, "points/pt-store__intruso"), {
      storeId: "pt-store", name: "Alta directa", active: true,
    })).rejects.toThrow();
    await expect(updateDoc(ref, { name: "Nombre directo" })).rejects.toThrow();
    await expect(updateDoc(ref, { commissionRate: 0.1 })).resolves.toBeUndefined();
    await expect(deleteDoc(ref)).rejects.toThrow();
    const foreign = env.authenticatedContext("pt-other").firestore();
    await expect(updateDoc(doc(foreign, ref.path), { commissionRate: 0 })).rejects.toThrow();
  });

  it("reintentar un alta confirmada no reemplaza la configuración más reciente", async () => {
    const owner = env.authenticatedContext("pt-owner").firestore();
    const original = { id: `pt-store__${crypto.randomUUID()}`, storeId: "pt-store", active: true, name: "Mesa del fondo",
      commissionRate: 0.2, createdAt: "2026-11-21T00:00:00Z", updatedAt: "2026-11-21T00:00:00Z" };
    const ref = doc(owner, "points", original.id);
    expect(await createPointTx(original)).toMatchObject({ id: original.id, name: original.name, commissionRate: 0.2 });
    await updateDoc(ref, { commissionRate: 0 });
    expect(await createPointTx(original)).toMatchObject({ id: original.id, commissionRate: 0 });
    expect((await getDoc(ref)).data()).toMatchObject({ name: original.name, commissionRate: 0 });
  });

  it("renombrar escribe el nombre sin alterar configuración reciente ni evidencia", async () => {
    const owner = env.authenticatedContext("pt-owner").firestore();
    const point = doc(owner, "points/pt-store__mostrador");
    const evidence = ["pointEntries/pe1", "pointOperations/pop1", "pointOperations/cut1", "pointExhibitors/pex1", "products/p1"]
      .map((path) => doc(owner, path));
    const originalEvidence = await Promise.all(evidence.map(async (ref) => (await getDoc(ref)).data()));
    await updateDoc(point, { commissionRate: 0, priceTierId: "t_new" });

    const input = { storeId: "pt-store", pointId: point.id, expectedName: "Mostrador centro", name: "Nombre nuevo" };
    const renamed = await renamePointTx(input);
    expect(renamed).toMatchObject({ id: point.id, name: "Nombre nuevo", commissionRate: 0, priceTierId: "t_new" });
    expect((await getDoc(point)).data()).toMatchObject({ name: "Nombre nuevo", commissionRate: 0, priceTierId: "t_new" });
    expect(await renamePointTx(input)).toEqual(renamed);
    expect(await renamePointTx({ ...input, name: "Otra edición" })).toBeNull();
    expect(await Promise.all(evidence.map(async (ref) => (await getDoc(ref)).data()))).toEqual(originalEvidence);
  });

  it("dos sesiones que corrigen el mismo nombre solo pueden guardar una edición", async () => {
    const first = env.authenticatedContext("pt-owner").firestore();
    const point = doc(first, "points/pt-store__rename-race");
    const input = { storeId: "pt-store", pointId: point.id, expectedName: "Ubicación inicial" };
    const a = renamePointTx({ ...input, name: "Vitrina norte" });
    const b = renamePointTx({ ...input, name: "Vitrina sur" }, colleague.app);

    const results = await Promise.all([a, b]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect((await getDoc(point)).data()).toMatchObject({
      name: results.find(Boolean)?.name, active: true, commissionRate: 0.15,
    });
  });

  it("dos sesiones no pueden crear puntos activos con el mismo nombre", async () => {
    const id = crypto.randomUUID();
    const name = `Mesa repetida ${id}`;
    const draft = { storeId: "pt-store", active: true, createdAt: "2026-11-21", updatedAt: "2026-11-21" };
    const a = createPointTx({ ...draft, id: `pt-store__${id}-a`, name });
    const b = createPointTx({ ...draft, id: `pt-store__${id}-b`, name: ` ${name.toUpperCase()} ` }, colleague.app);

    const results = await Promise.allSettled([a, b]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.find((result) => result.status === "rejected")).toMatchObject({
      reason: { code: "functions/already-exists" },
    });
  });

  it("cinco sesiones que dan de alta el mismo nombre a la vez dejan un solo punto", async () => {
    const extra = await Promise.all([operatorApp(), operatorApp(), operatorApp()]);
    await env.withSecurityRulesDisabled(async (ctx) => {
      await updateDoc(doc(ctx.firestore(), "adminStores/pt-store"), {
        memberUids: ["pt-owner", operator.uid, colleague.uid, ...extra.map((app) => app.uid)],
      });
    });
    const id = crypto.randomUUID();
    const name = `Mesa concurrida ${id}`;
    const draft = { storeId: "pt-store", active: true };
    const started = performance.now();
    const outcomes = await Promise.allSettled([
      createPointTx({ ...draft, id: `pt-store__${id}-a`, name }, operator.app),
      createPointTx({ ...draft, id: `pt-store__${id}-b`, name: ` ${name.toUpperCase()} ` }, colleague.app),
      ...extra.map((app, index) =>
        createPointTx({ ...draft, id: `pt-store__${id}-${String.fromCharCode(99 + index)}`, name: `${name} ` }, app.app)),
    ]);
    const waited = performance.now() - started;

    expect(outcomes.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    for (const outcome of outcomes.filter((result) => result.status === "rejected")) {
      expect(outcome.reason, "las demás altas se rechazan con el motivo del nombre ocupado")
        .toMatchObject({ code: "functions/already-exists" });
    }
    // Whoever wins, the other four hear the reason right away, not seconds later.
    expect(waited, "las cinco sesiones reciben respuesta prontamente").toBeLessThan(2_500);
    const owner = env.authenticatedContext("pt-owner").firestore();
    const store = await getDocs(query(collection(owner, "points"), where("storeId", "==", "pt-store")));
    expect(store.docs.filter((point) => String(point.get("name")).trim().toLowerCase() === name.toLowerCase())).toHaveLength(1);
  }, 30_000);

  it("#611: un nombre formado sólo por caracteres invisibles se rechaza en el servidor", async () => {
    const id = crypto.randomUUID();
    // Relleno hangul, selector de variación y un control: nada legible.
    for (const blank of ["\u3164\u3164", "A\uFE00".slice(1), "\u0007", "\u2800", "\u034F", "\u{E0100}", "\u180B", "\u17B4", "\u180F", "\u180E", "\u061C"]) {
      await expect(createPointTx({ id: `pt-store__${id}-${blank.length}`, storeId: "pt-store", name: blank }))
        .rejects.toMatchObject({ code: "functions/invalid-argument" });
    }
    const owner = env.authenticatedContext("pt-owner").firestore();
    for (const suffix of ["1", "2"]) {
      expect((await getDoc(doc(owner, `points/pt-store__${id}-${suffix}`))).exists()).toBe(false);
    }
  });

  it("el renombre rechaza tiendas ajenas y puntos desactivados", async () => {
    const input = { storeId: "pt-store", pointId: "pt-store__vitrina", expectedName: "Vitrina plaza", name: "Otro nombre" };
    await expect(renamePointTx(input, outsider.app)).rejects.toMatchObject({ code: "functions/permission-denied" });

    const owner = env.authenticatedContext("pt-owner").firestore();
    const point = doc(owner, "points/pt-store__vitrina");
    await updateDoc(point, { active: false });
    await expect(renamePointTx(input)).rejects.toThrow(/punto activo/i);
    expect((await getDoc(point)).data()).toMatchObject({ name: "Vitrina plaza", active: false });
  });

  it("nombres que sólo se distinguen por sus espacios internos se toman como el mismo", async () => {
    const id = crypto.randomUUID();
    await createPointTx({ id: `pt-store__${id}-espacios`, storeId: "pt-store", name: `Caja ${id}` });
    // Doble espacio, espacio duro y tabulador dibujan la misma etiqueta en el listado.
    await expect(createPointTx({ id: `pt-store__${id}-doble`, storeId: "pt-store", name: `Caja  ${id}` }))
      .rejects.toMatchObject({ code: "functions/already-exists" });
    await expect(createPointTx({ id: `pt-store__${id}-duro`, storeId: "pt-store", name: `Caja\u00A0${id}` }))
      .rejects.toMatchObject({ code: "functions/already-exists" });
    await expect(createPointTx({ id: `pt-store__${id}-tab`, storeId: "pt-store", name: `Caja\t${id}` }))
      .rejects.toMatchObject({ code: "functions/already-exists" });

    await createPointTx({ id: `pt-store__${id}-otro`, storeId: "pt-store", name: `Otro ${id}` });
    await expect(renamePointTx({ storeId: "pt-store", pointId: `pt-store__${id}-otro`, expectedName: `Otro ${id}`, name: `  Caja   ${id}  ` }))
      .rejects.toMatchObject({ code: "functions/already-exists" });
  });

  it("un nombre con caracteres invisibles es el mismo nombre, y uno sólo invisible no es nombre", async () => {
    const id = crypto.randomUUID();
    // Un espacio de ancho cero dentro de la palabra o un guion suave no dibujan nada.
    await createPointTx({ id: `pt-store__${id}-invisible`, storeId: "pt-store", name: `Caja\u200B${id}` });
    await expect(createPointTx({ id: `pt-store__${id}-limpio`, storeId: "pt-store", name: `Caja${id}` }))
      .rejects.toMatchObject({ code: "functions/already-exists" });
    // r3: la familia de selectores de variación (el 180F omitido incluido)
    // recibe el MISMO tratamiento invisible dentro del nombre: el punto se
    // crea con el carácter crudo, pero es el mismo nombre que su forma limpia.
    await createPointTx({ id: `pt-store__${id}-fvs`, storeId: "pt-store", name: `Vit\u180F${id}` });
    await expect(createPointTx({ id: `pt-store__${id}-fvs-limpio`, storeId: "pt-store", name: `Vit${id}` }))
      .rejects.toMatchObject({ code: "functions/already-exists" });
    await createPointTx({ id: `pt-store__${id}-guion`, storeId: "pt-store", name: `C\u00ADaja ${id}` });
    await expect(createPointTx({ id: `pt-store__${id}-sin-guion`, storeId: "pt-store", name: `Caja ${id}` }))
      .rejects.toMatchObject({ code: "functions/already-exists" });
    await createPointTx({ id: `pt-store__${id}-otro`, storeId: "pt-store", name: `Otro ${id}` });
    await expect(renamePointTx({ storeId: "pt-store", pointId: `pt-store__${id}-otro`, expectedName: `Otro ${id}`, name: `Caja\u200B${id}` }))
      .rejects.toMatchObject({ code: "functions/already-exists" });

    // Sin nada visible no hay nombre.
    for (const blank of ["\u200B", " \u00AD\u200B ", "\u2060", "\u2800", "\u034F", "\u{E0100}", "\u180B", "\u17B4", "\u180F"]) {
      await expect(createPointTx({ id: `pt-store__${id}-vacio`, storeId: "pt-store", name: blank }))
        .rejects.toMatchObject({ code: "functions/invalid-argument" });
    }
    await expect(renamePointTx({ storeId: "pt-store", pointId: `pt-store__${id}-otro`, expectedName: `Otro ${id}`, name: "\u200B" }))
      .rejects.toMatchObject({ code: "functions/invalid-argument" });
  });

  it("el orden y el reintento no cambian la regla de espacios", async () => {
    const id = crypto.randomUUID();
    // El nombre irregular guardado primero también bloquea al limpio.
    await createPointTx({ id: `pt-store__${id}-irregular`, storeId: "pt-store", name: `Caja   tres ${id}` });
    await expect(createPointTx({ id: `pt-store__${id}-limpio`, storeId: "pt-store", name: `Caja tres ${id}` }))
      .rejects.toMatchObject({ code: "functions/already-exists" });
    // Un salto de línea entre palabras es un espacio.
    await createPointTx({ id: `pt-store__${id}-salto`, storeId: "pt-store", name: `Caja\nx ${id}` });
    await expect(createPointTx({ id: `pt-store__${id}-linea`, storeId: "pt-store", name: `Caja x ${id}` }))
      .rejects.toMatchObject({ code: "functions/already-exists" });
    // Reintentar un alta con más espacios devuelve el punto tal cual, sin reescribir su nombre.
    const first = await createPointTx({ id: `pt-store__${id}-reintento`, storeId: "pt-store", name: `Mesa dos ${id}` });
    expect(await createPointTx({ id: `pt-store__${id}-reintento`, storeId: "pt-store", name: `Mesa  dos ${id}` })).toEqual(first);
    const owner = env.authenticatedContext("pt-owner").firestore();
    expect((await getDoc(doc(owner, "points", `pt-store__${id}-reintento`))).get("name")).toBe(`Mesa dos ${id}`);
  });

  it("renombrar hacia un nombre ocupado se rechaza con el motivo", async () => {
    const id = crypto.randomUUID();
    await createPointTx({ id: `pt-store__${id}-uno`, storeId: "pt-store", name: `Mesa uno ${id}` });
    await createPointTx({ id: `pt-store__${id}-dos`, storeId: "pt-store", name: `Mesa dos ${id}` });

    await expect(renamePointTx({ storeId: "pt-store", pointId: `pt-store__${id}-dos`, expectedName: `Mesa dos ${id}`, name: `MESA UNO ${id}` }))
      .rejects.toMatchObject({ code: "functions/already-exists" });
    const owner = env.authenticatedContext("pt-owner").firestore();
    expect((await getDoc(doc(owner, "points", `pt-store__${id}-dos`))).get("name")).toBe(`Mesa dos ${id}`);
  });

  it("altas inválidas o de fuera de la tienda no crean puntos", async () => {
    const id = crypto.randomUUID();
    await expect(createPointTx({ id: `otro-proyecto__${id}`, storeId: "pt-store", name: `Sin prefijo ${id}` }))
      .rejects.toMatchObject({ code: "functions/invalid-argument" });
    await expect(createPointTx({ id: `pt-store__${id}-ajeno`, storeId: "pt-store", name: `Ajeno ${id}` }, outsider.app))
      .rejects.toMatchObject({ code: "functions/permission-denied" });

    // Sin sesión: una app sin usuario, conectada sólo al emulador de Functions.
    const anonymous = initializeApp({ projectId: "store-os-dev", apiKey: "demo-api-key" }, `anon-${id}`);
    const [host, port] = (process.env.FUNCTIONS_EMULATOR_HOST ?? "127.0.0.1:5001").split(":");
    connectFunctionsEmulator(getFunctions(anonymous, "us-east1"), host, Number(port));
    await expect(saveIdentity(anonymous, { action: "create", storeId: "pt-store", pointId: `pt-store__${id}-anon`, name: `Anónimo ${id}` }))
      .rejects.toMatchObject({ code: "functions/unauthenticated" });

    const owner = env.authenticatedContext("pt-owner").firestore();
    const created = (await getDocs(query(collection(owner, "points"), where("storeId", "==", "pt-store")))).docs
      .filter((point) => String(point.get("name")).includes(id));
    expect(created).toHaveLength(0);
  });

  it("el cliente no lee ni escribe la revisión ni los boletos de identidad", async () => {
    const owner = env.authenticatedContext("pt-owner").firestore();
    const identity = "adminStores/pt-store/pointIdentity";
    await expect(getDoc(doc(owner, `${identity}/revision`))).rejects.toThrow();
    await expect(getDoc(doc(owner, `${identity}/tickets/tickets/1`))).rejects.toThrow();
    await expect(setDoc(doc(owner, `${identity}/tickets/tickets/999`), { pointId: "pt-store__vitrina", name: "Falso" })).rejects.toThrow();
    await expect(setDoc(doc(owner, `${identity}/revision`), { revision: 0 })).rejects.toThrow();
  });

  it("un nombre libre se reutiliza sin tocar el punto anterior, y es independiente por tienda", async () => {
    const id = crypto.randomUUID();
    const name = `Vitrina libre ${id}`;
    const original = { id: `pt-store__${id}`, storeId: "pt-store", name };
    const replacement = { ...original, id: `pt-store__otra-${id}` };
    await createPointTx(original);
    await expect(createPointTx(replacement)).rejects.toMatchObject({ code: "functions/already-exists" });
    await expect(createPointTx({ id: `pt-foreign__${id}`, storeId: "pt-foreign", name }, outsider.app))
      .resolves.toMatchObject({ storeId: "pt-foreign", name });
    await renamePointTx({ storeId: original.storeId, pointId: original.id, expectedName: name, name: `Nombre nuevo ${id}` });
    await expect(createPointTx(replacement)).resolves.toMatchObject({ id: replacement.id, name });
    const owner = env.authenticatedContext("pt-owner").firestore();
    expect((await getDoc(doc(owner, "points", original.id))).get("name")).toBe(`Nombre nuevo ${id}`);
    await updateDoc(doc(owner, "points", replacement.id), { active: false });
    await expect(updateDoc(doc(owner, "points", replacement.id), { active: true })).rejects.toThrow();
    await expect(createPointTx({ ...replacement, id: `pt-store__libre-${id}` })).resolves.toMatchObject({ name });
  });

  it("una creación y un renombre que compiten por el mismo nombre dejan un solo ganador", async () => {
    // Six rounds: the race is decided by timing, and every round must end the
    // same way — one winner and a refusal that names the taken name, never an
    // opaque "internal" after seconds of waiting.
    let waited = 0;
    for (let round = 1; round <= 6; round++) {
      const id = crypto.randomUUID();
      const original = { storeId: "pt-store", id: `pt-store__este-${id}`, name: `Vitrina este ${id}` };
      const name = `Vitrina compartida ${id}`;
      await createPointTx(original);
      const started = performance.now();
      const outcomes = await Promise.allSettled([
        createPointTx({ ...original, id: `pt-store__otro-${id}`, name }, colleague.app),
        renamePointTx({ storeId: original.storeId, pointId: original.id, expectedName: original.name, name }),
      ]);
      waited += performance.now() - started;

      expect(outcomes.filter((result) => result.status === "fulfilled"), `ronda ${round}: un solo ganador`).toHaveLength(1);
      expect(outcomes.find((result) => result.status === "rejected")?.reason, `ronda ${round}: rechazo con motivo`)
        .toMatchObject({ code: "functions/already-exists" });
    }
    expect(waited, "las seis rondas se resuelven sin esperas de segundos").toBeLessThan(6_000);
  }, 60_000);

  it("sin sesión no hay lecturas de puntos ni evidencia", async () => {
    const anon = env.unauthenticatedContext().firestore();
    await expect(getDoc(doc(anon, "points/pt-store__mostrador"))).rejects.toThrow();
    await expect(getDoc(doc(anon, "pointEntries/pe1"))).rejects.toThrow();
    await expect(getDoc(doc(anon, "pointExhibitors/pex1"))).rejects.toThrow();
  });
});
