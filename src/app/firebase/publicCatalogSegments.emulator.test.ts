import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { initializeTestEnvironment, type RulesTestEnvironment } from "@firebase/rules-unit-testing";
import { collection, doc, getDoc, getDocs, query, setDoc, updateDoc, deleteDoc, where } from "firebase/firestore";
import { readFileSync } from "node:fs";

// #547 — segments of the ACTIVE version are anonymous-readable; staging
// segments of the next version are not. Operators write only their own
// store's segments; the version may not flip through a segment write.

let env: RulesTestEnvironment;

const segDoc = (version: string, storeId = "olivia") => ({
  index: 0,
  storeId,
  storeSlug: storeId,
  version,
  products: [{ productSlug: "anillo-luna", name: "Anillo Luna" }],
});

describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)("#547 segmentos del catálogo (reglas)", () => {
  beforeAll(async () => {
    env = await initializeTestEnvironment({
      projectId: "store-os-dev",
      firestore: { rules: readFileSync("firestore.rules", "utf8") },
    });
  });
  beforeEach(async () => {
    await env.clearFirestore();
    await env.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      await setDoc(doc(fs, "users/fer-uid"), { role: "member" });
      await setDoc(doc(fs, "users/member-uid"), { role: "member" });
      await setDoc(doc(fs, "users/foreign-uid"), { role: "member" });
      await setDoc(doc(fs, "adminStores/olivia"), { ownerUid: "fer-uid", memberUids: ["fer-uid", "member-uid"] });
      await setDoc(doc(fs, "adminStores/otra"), { ownerUid: "foreign-uid", memberUids: ["foreign-uid"] });
      // #374 r2: ownsStoreSlug demands the canonical store slug AND its
      // reservation (stores/{id}.slug + slugs/{slug}.storeId).
      await setDoc(doc(fs, "stores/olivia"), { slug: "olivia", name: "Olivia" });
      await setDoc(doc(fs, "stores/otra"), { slug: "otra", name: "Otra" });
      await setDoc(doc(fs, "slugs/olivia"), { storeId: "olivia" });
      await setDoc(doc(fs, "slugs/otra"), { storeId: "otra" });
    });
  });
  afterAll(async () => {
    await env?.cleanup();
  });

  it("el segmento de la versión ACTIVA lee anónimo; el de preparación NO", async () => {
    const owner = env.authenticatedContext("fer-uid").firestore();
    // Active manifest points at v1.
    await setDoc(doc(owner, "publicCatalogs/olivia"), {
      storeId: "olivia", storeSlug: "olivia", version: "v1", categories: [], segments: [], segmentOf: {}, fingerprint: "fp",
    });
    await setDoc(doc(owner, "publicCatalogSegments/olivia__v1__000"), segDoc("v1"));
    await setDoc(doc(owner, "publicCatalogSegments/olivia__v2__000"), segDoc("v2"));
    const anon = env.unauthenticatedContext().firestore();
    expect((await getDoc(doc(anon, "publicCatalogSegments/olivia__v1__000"))).exists()).toBe(true);
    await expect(getDoc(doc(anon, "publicCatalogSegments/olivia__v2__000"))).rejects.toThrow();
  });

  it("una sesión autenticada de otra tienda no puede leer segmentos activos", async () => {
    const owner = env.authenticatedContext("fer-uid").firestore();
    await setDoc(doc(owner, "publicCatalogs/olivia"), {
      storeId: "olivia", storeSlug: "olivia", version: "v1", categories: [], segments: [], segmentOf: {}, fingerprint: "fp",
    });
    await setDoc(doc(owner, "publicCatalogSegments/olivia__v1__000"), segDoc("v1"));
    const foreign = env.authenticatedContext("foreign-uid").firestore();
    await expect(getDoc(doc(foreign, "publicCatalogSegments/olivia__v1__000"))).rejects.toThrow();
  });

  it("una consulta autenticada solo lista segmentos de tiendas donde tiene membresía", async () => {
    const owner = env.authenticatedContext("fer-uid").firestore();
    await setDoc(doc(owner, "publicCatalogSegments/olivia__v1__000"), segDoc("v1"));
    const member = env.authenticatedContext("member-uid").firestore();
    const ownSegments = await getDocs(query(collection(member, "publicCatalogSegments"), where("storeId", "==", "olivia")));
    expect(ownSegments.size).toBe(1);
    const foreign = env.authenticatedContext("foreign-uid").firestore();
    await expect(getDocs(query(collection(foreign, "publicCatalogSegments"), where("storeId", "==", "olivia"))))
      .rejects.toThrow();
  });

  it("el detalle versionado solo lee cuando corresponde a la versión activa", async () => {
    await env.withSecurityRulesDisabled(async (context) => {
      const admin = context.firestore();
      await setDoc(doc(admin, "publicStores/olivia"), { storeId: "olivia", slug: "olivia", catalogVersion: "v1" });
      await setDoc(doc(admin, "publicProducts/olivia__pieza__v1"), { storeId: "olivia", storeSlug: "olivia", catalogVersion: "v1" });
      await setDoc(doc(admin, "publicProducts/olivia__pieza__v2"), { storeId: "olivia", storeSlug: "olivia", catalogVersion: "v2" });
    });
    const anon = env.unauthenticatedContext().firestore();
    expect((await getDoc(doc(anon, "publicProducts/olivia__pieza__v1"))).exists()).toBe(true);
    await expect(getDoc(doc(anon, "publicProducts/olivia__pieza__v2"))).rejects.toThrow();
  });

  it("al activar la versión nueva, el segmento viejo deja de leerse y el nuevo sí", async () => {
    const owner = env.authenticatedContext("fer-uid").firestore();
    await setDoc(doc(owner, "publicCatalogs/olivia"), {
      storeId: "olivia", storeSlug: "olivia", version: "v1", categories: [], segments: [], segmentOf: {}, fingerprint: "fp",
    });
    await setDoc(doc(owner, "publicCatalogSegments/olivia__v1__000"), segDoc("v1"));
    await setDoc(doc(owner, "publicCatalogSegments/olivia__v2__000"), segDoc("v2"));
    await updateDoc(doc(owner, "publicCatalogs/olivia"), { version: "v2" });
    const anon = env.unauthenticatedContext().firestore();
    await expect(getDoc(doc(anon, "publicCatalogSegments/olivia__v1__000"))).rejects.toThrow();
    expect((await getDoc(doc(anon, "publicCatalogSegments/olivia__v2__000"))).exists()).toBe(true);
  });

  it("un segmento que declara OTRA tienda no se sirve bajo esta ruta", async () => {
    const owner = env.authenticatedContext("fer-uid").firestore();
    await setDoc(doc(owner, "publicCatalogs/olivia"), {
      storeId: "olivia", storeSlug: "olivia", version: "v2", categories: [], segments: [], segmentOf: {}, fingerprint: "fp",
    });
    const foreign = env.authenticatedContext("foreign-uid").firestore();
    await setDoc(doc(foreign, "publicCatalogs/otra"), {
      storeId: "otra", storeSlug: "otra", version: "v1", categories: [], segments: [], segmentOf: {}, fingerprint: "fp",
    });
    await setDoc(doc(foreign, "publicCatalogSegments/otra__v1__000"), segDoc("v1", "otra"));
    // …but a doc claiming storeSlug "olivia" while belonging to otra must not
    // serve under olivia's route: the active-version check reads OLIVIA's
    // manifest, whose active version is v2.
    await env.withSecurityRulesDisabled(async (ctx) => { await setDoc(doc(ctx.firestore(), "publicCatalogSegments/otra__v1__001"), { ...segDoc("v1", "otra"), storeSlug: "olivia" }); });
    const anon = env.unauthenticatedContext().firestore();
    await expect(getDoc(doc(anon, "publicCatalogSegments/otra__v1__001"))).rejects.toThrow();
    expect((await getDoc(doc(anon, "publicCatalogSegments/otra__v1__000"))).exists()).toBe(true);
  });

  it("operadoras escriben segmentos de SU tienda con la MISMA versión; ajenas no escriben", async () => {
    const owner = env.authenticatedContext("fer-uid").firestore();
    const member = env.authenticatedContext("member-uid").firestore();
    await setDoc(doc(member, "publicCatalogSegments/olivia__v3__000"), segDoc("v3"));
    // Incremental edit: same version rewrite is allowed.
    await updateDoc(doc(owner, "publicCatalogSegments/olivia__v3__000"), {
      products: [{ productSlug: "anillo-luna", name: "Anillo Luna editado" }],
    });
    // Flipping the version THROUGH a segment write is denied.
    await expect(updateDoc(doc(owner, "publicCatalogSegments/olivia__v3__000"), { version: "v4" })).rejects.toThrow();
    const foreign = env.authenticatedContext("foreign-uid").firestore();
    await expect(setDoc(doc(foreign, "publicCatalogSegments/olivia__v3__001"), segDoc("v3"))).rejects.toThrow();
    // Cleanup is the owner's.
    await deleteDoc(doc(owner, "publicCatalogSegments/olivia__v3__000"));
  });
});
