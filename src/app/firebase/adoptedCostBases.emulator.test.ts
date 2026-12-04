// #630 — costBases: the FROZEN transition cost base a store adopted for
// merchandise registered before the historical-cost policy. Create-only by
// the store's own operators; immutable afterwards; never cross-store.
import { readFileSync } from "node:fs";
import { initializeTestEnvironment } from "@firebase/rules-unit-testing";
import { doc, getDoc, runTransaction, setDoc, updateDoc } from "firebase/firestore";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { FIREBASE_DEV_PROJECT_ID } from "./projectIds";

const NOW = "2026-12-02T10:00:00.000Z";
let env: ReturnType<typeof initializeTestEnvironment> extends Promise<infer T> ? T : never;

describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)("#630 costBases — reglas", () => {
  beforeAll(async () => {
    env = await initializeTestEnvironment({
      projectId: FIREBASE_DEV_PROJECT_ID,
      firestore: { rules: readFileSync("firestore.rules", "utf8") },
    });
  });

  beforeEach(async () => {
    await env.clearFirestore();
    await env.withSecurityRulesDisabled(async (context) => {
      const admin = context.firestore();
      await setDoc(doc(admin, "adminStores", "s1"), { ownerUid: "owner", memberUids: ["member"] });
      await setDoc(doc(admin, "adminStores", "s2"), { ownerUid: "owner2", memberUids: ["member2"] });
    });
  });

  afterAll(async () => { await env?.cleanup(); });

  it("un miembro adopta la base de SU tienda y queda congelada: crear sí, editar jamás", async () => {
    const member = env.authenticatedContext("member").firestore();
    const base = { id: "s1__p1__-", storeId: "s1", productId: "p1", variantId: null, unitCost: 80, provenance: "catalog_at_adoption", adoptedAt: NOW, adoptedBy: "member" };
    await setDoc(doc(member, "costBases", base.id), base);
    expect((await getDoc(doc(member, "costBases", base.id))).exists()).toBe(true);
    // Congelada: nunca se actualiza al costo vigente futuro (#630).
    await expect(updateDoc(doc(member, "costBases", base.id), { unitCost: 100 })).rejects.toMatchObject({ code: "permission-denied" });
  });

  it("permite sellar transaccionalmente una base todavía inexistente de su tienda", async () => {
    const member = env.authenticatedContext("member").firestore();
    const base = { id: "s1__p1__-", storeId: "s1", productId: "p1", variantId: null, unitCost: 80, provenance: "catalog_at_adoption", adoptedAt: NOW, adoptedBy: "member" };
    const ref = doc(member, "costBases", base.id);

    await runTransaction(member, async (tx) => {
      const current = await tx.get(ref);
      if (!current.exists()) tx.set(ref, base);
    });

    expect((await getDoc(ref)).data()).toMatchObject(base);
  });

  it("no permite sondear bases inexistentes de otra tienda", async () => {
    const outsider = env.authenticatedContext("member2").firestore();
    const ref = doc(outsider, "costBases", "s1__p1__-");

    await expect(runTransaction(outsider, async (tx) => tx.get(ref)))
      .rejects.toMatchObject({ code: "permission-denied" });
  });

  it("una operadora de OTRA tienda no puede adoptar bajo la identidad ajena", async () => {
    const outsider = env.authenticatedContext("member2").firestore();
    await expect(setDoc(doc(outsider, "costBases", "s1__px__-"), {
      id: "s1__px__-", storeId: "s1", productId: "px", variantId: null, unitCost: 5, provenance: "catalog_at_adoption", adoptedAt: NOW, adoptedBy: "member2",
    })).rejects.toMatchObject({ code: "permission-denied" });
  });

  it("lecturas acotadas a la membresía: anónimo no lee, miembro sí", async () => {
    await env.withSecurityRulesDisabled(async (context) => {
      await setDoc(doc(context.firestore(), "costBases", "s1__p1__-"), {
        id: "s1__p1__-", storeId: "s1", productId: "p1", variantId: null, unitCost: 80, provenance: "catalog_at_adoption", adoptedAt: NOW, adoptedBy: "member",
      });
    });
    await expect(getDoc(doc(env.unauthenticatedContext().firestore(), "costBases", "s1__p1__-"))).rejects.toMatchObject({ code: "permission-denied" });
    const member = env.authenticatedContext("member").firestore();
    expect((await getDoc(doc(member, "costBases", "s1__p1__-"))).exists()).toBe(true);
    const other = env.authenticatedContext("member2").firestore();
    await expect(getDoc(doc(other, "costBases", "s1__p1__-"))).rejects.toMatchObject({ code: "permission-denied" });
  });
});
