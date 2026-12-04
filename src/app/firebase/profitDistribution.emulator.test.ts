import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { initializeTestEnvironment, type RulesTestEnvironment } from "@firebase/rules-unit-testing";
import { deleteDoc, doc, setDoc, updateDoc } from "firebase/firestore";
import { readFileSync } from "node:fs";

let env: RulesTestEnvironment;

describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)("#632 reglas de autorización de repartos", () => {
  beforeAll(async () => {
    env = await initializeTestEnvironment({
      projectId: "store-os-dev",
      firestore: { rules: readFileSync("firestore.rules", "utf8") },
    });
    await env.withSecurityRulesDisabled(async (context) => {
      const firestore = context.firestore();
      await setDoc(doc(firestore, "adminStores/dist-store"), { ownerUid: "owner-user", memberUids: ["owner-user", "member-user"] });
      await setDoc(doc(firestore, "profitDistributions/saved"), {
        id: "saved", storeId: "dist-store", period: "2026-10", authorizedAmountCents: 100,
        createdBy: "owner-user", authorizedByUid: "owner-user", status: "authorized",
      });
    });
  });
  afterAll(async () => { await env?.cleanup(); });

  it("deniega escrituras directas del SDK incluso a la dueña; solo la callable puede crear", async () => {
    const owner = env.authenticatedContext("owner-user").firestore();
    await expect(setDoc(doc(owner, "profitDistributions/direct"), {
      id: "direct", storeId: "dist-store", period: "2026-10", authorizedAmountCents: 100,
      createdBy: "owner-user", authorizedByUid: "owner-user", status: "authorized",
    })).rejects.toThrow(/PERMISSION/i);
  });

  it("mantiene el historial inmutable y bloquea escritura de miembros", async () => {
    const owner = env.authenticatedContext("owner-user").firestore();
    const member = env.authenticatedContext("member-user").firestore();
    await expect(updateDoc(doc(owner, "profitDistributions/saved"), { authorizedAmountCents: 1 })).rejects.toThrow(/PERMISSION/i);
    await expect(deleteDoc(doc(owner, "profitDistributions/saved"))).rejects.toThrow(/PERMISSION/i);
    await expect(setDoc(doc(member, "profitDistributions/member"), {
      id: "member", storeId: "dist-store", period: "2026-10", authorizedAmountCents: 100,
      createdBy: "member-user", authorizedByUid: "member-user", status: "authorized",
    })).rejects.toThrow(/PERMISSION/i);
  });
});
