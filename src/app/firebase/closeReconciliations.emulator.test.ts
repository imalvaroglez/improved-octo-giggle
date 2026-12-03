import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { initializeTestEnvironment, type RulesTestEnvironment } from "@firebase/rules-unit-testing";
import { doc, getDoc, setDoc, updateDoc, deleteDoc } from "firebase/firestore";
import { readFileSync } from "node:fs";

// #631: the period's collections reconciliation is store-scoped money
// evidence — members READ, only the OWNER writes (with updatedBy == self),
// the doc id must match, deletes are always denied (supersede by saving).

let env: RulesTestEnvironment;

const DOC = {
  id: "olivia__2026-11",
  storeId: "olivia",
  period: "2026-11",
  observed: { cashCents: 30000, transferCents: 52000 },
  revision: 0,
  updatedBy: "fer-uid",
  updatedAt: "2026-12-01T10:00:00.000Z",
};

describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)("#631 conciliación de cobros (reglas)", () => {
  beforeAll(async () => {
    env = await initializeTestEnvironment({
      projectId: "store-os-dev",
      firestore: { rules: readFileSync("firestore.rules", "utf8") },
    });
    await env.clearFirestore();
    await env.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      await setDoc(doc(fs, "users/fer-uid"), { role: "member" });
      await setDoc(doc(fs, "users/member-uid"), { role: "member" });
      await setDoc(doc(fs, "users/foreign-uid"), { role: "member" });
      await setDoc(doc(fs, "adminStores/olivia"), { ownerUid: "fer-uid", memberUids: ["fer-uid", "member-uid"] });
    });
  });
  afterAll(async () => {
    await env?.cleanup();
  });

  it("la dueña crea y actualiza la conciliación de su tienda con su propio uid", async () => {
    const owner = env.authenticatedContext("fer-uid").firestore();
    await setDoc(doc(owner, "closeReconciliations/olivia__2026-11"), DOC);
    expect((await getDoc(doc(owner, "closeReconciliations/olivia__2026-11"))).exists()).toBe(true);
    await updateDoc(doc(owner, "closeReconciliations/olivia__2026-11"), {
      observed: { cashCents: 30000, transferCents: 60000 },
      revision: 1,
      updatedBy: "fer-uid",
      updatedAt: "2026-12-01T11:00:00.000Z",
    });
    // Nunca se borra: una conciliación se sustituye guardando.
    await expect(deleteDoc(doc(owner, "closeReconciliations/olivia__2026-11"))).rejects.toThrow();
  });

  it("el id del documento debe coincidir con el cuerpo", async () => {
    const owner = env.authenticatedContext("fer-uid").firestore();
    await expect(setDoc(doc(owner, "closeReconciliations/otro"), { ...DOC, id: "otro-id" })).rejects.toThrow();
  });

  it("un miembro NO dueño lee pero no escribe; un usuario ajeno no lee", async () => {
    const member = env.authenticatedContext("member-uid").firestore();
    expect((await getDoc(doc(member, "closeReconciliations/olivia__2026-11"))).exists()).toBe(true);
    await expect(setDoc(doc(member, "closeReconciliations/olivia__2026-12"), { ...DOC, period: "2026-12", id: "olivia__2026-12" })).rejects.toThrow();
    await expect(updateDoc(doc(member, "closeReconciliations/olivia__2026-11"), { revision: 5 })).rejects.toThrow();
    const foreign = env.authenticatedContext("foreign-uid").firestore();
    await expect(getDoc(doc(foreign, "closeReconciliations/olivia__2026-11"))).rejects.toThrow();
  });
});
