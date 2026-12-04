import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { initializeTestEnvironment, type RulesTestEnvironment } from "@firebase/rules-unit-testing";
import { doc, getDoc, setDoc } from "firebase/firestore";
import { initializeFirestore } from "firebase/firestore";
import { initializeApp, type FirebaseApp } from "firebase/app";
import { connectAuthEmulator, createUserWithEmailAndPassword, getAuth } from "firebase/auth";
import { connectFunctionsEmulator, getFunctions, httpsCallable } from "firebase/functions";
import { readFileSync } from "node:fs";

let env: RulesTestEnvironment;
let app: FirebaseApp;
let db: ReturnType<typeof initializeFirestore>;

async function call(data: Record<string, unknown>) {
  const functions = getFunctions(app, "us-east1");
  const [host, port] = (process.env.FUNCTIONS_EMULATOR_HOST ?? "127.0.0.1:5001").split(":");
  connectFunctionsEmulator(functions, host, Number(port));
  return httpsCallable(functions, "authorizeProfitDistribution")(data);
}

describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)("#632 autorización de reparto por callable", () => {
  beforeAll(async () => {
    env = await initializeTestEnvironment({
      projectId: "store-os-dev",
      firestore: { rules: readFileSync("firestore.rules", "utf8") },
    });
    app = initializeApp({ projectId: "store-os-dev", apiKey: "demo-api-key", authDomain: "store-os-dev.firebaseapp.com" }, `dist-${Date.now()}`);
    const auth = getAuth(app);
    const [authHost, authPort] = (process.env.FIREBASE_AUTH_EMULATOR_HOST ?? "127.0.0.1:9099").split(":");
    connectAuthEmulator(auth, `http://${authHost}:${authPort}`, { disableWarnings: true });
    const user = await createUserWithEmailAndPassword(auth, `distribution-${Date.now()}@example.test`, "password123");
    db = initializeFirestore(app, { experimentalAutoDetectLongPolling: true });
    const [fsHost, fsPort] = (process.env.FIRESTORE_EMULATOR_HOST ?? "127.0.0.1:8080").split(":");
    const { connectFirestoreEmulator } = await import("firebase/firestore");
    connectFirestoreEmulator(db, fsHost, Number(fsPort));
    await env.withSecurityRulesDisabled(async (context) => {
      const adminDb = context.firestore();
      await setDoc(doc(adminDb, "adminStores/distribution-store"), { ownerUid: user.user.uid, memberUids: [user.user.uid] });
      await setDoc(doc(adminDb, "closes/distribution-store__2026-11__v1"), {
        id: "distribution-store__2026-11__v1", storeId: "distribution-store", period: "2026-11", version: 1,
        state: "closed", totals: { operatingResultCents: 30000 },
      });
    });
  });
  afterAll(async () => { await env?.cleanup(); });

  it("solo guarda una intención autorizada por la dueña y dentro de la utilidad pendiente", async () => {
    const input = {
      storeId: "distribution-store", period: "2026-11", closeId: "distribution-store__2026-11__v1", intentId: "first",
      authorizedAmountCents: 10000, split: { ferCents: 5000, oliviaCents: 3000, investorCents: 2000 },
    };
    const result = await call(input);
    expect(result.data).toMatchObject({ id: "distribution-store__2026-11__first" });
    const saved = await getDoc(doc(db, "profitDistributions/distribution-store__2026-11__first"));
    expect(saved.data()).toMatchObject({ authorizedAmountCents: 10000, createdBy: (await getAuth(app).currentUser)!.uid });
    await expect(call(input)).resolves.toMatchObject({ data: { id: "distribution-store__2026-11__first" } });
    await expect(call({ ...input, authorizedAmountCents: 9000, split: { ferCents: 4500, oliviaCents: 2700, investorCents: 1800 } }))
      .rejects.toMatchObject({ code: "functions/already-exists" });
    await expect(call({ ...input, intentId: "too-much", authorizedAmountCents: 25000, split: { ferCents: 12500, oliviaCents: 7500, investorCents: 5000 } }))
      .rejects.toMatchObject({ code: "functions/failed-precondition" });
    await expect(call({ ...input, intentId: "wrong-split", split: { ferCents: 4000, oliviaCents: 3000, investorCents: 3000 } }))
      .rejects.toMatchObject({ code: "functions/invalid-argument" });

    const concurrent = (intentId: string) => call({ ...input, intentId, authorizedAmountCents: 11000,
      split: { ferCents: 5500, oliviaCents: 3300, investorCents: 2200 } });
    const races = await Promise.allSettled([concurrent("race-a"), concurrent("race-b")]);
    expect(races.filter((race) => race.status === "fulfilled")).toHaveLength(1);
    let totalAuthorized = 0;
    await env.withSecurityRulesDisabled(async (context) => {
      const savedDocs = await context.firestore().collection("profitDistributions").where("storeId", "==", "distribution-store").get();
      totalAuthorized = savedDocs.docs.reduce((sum, snapshot) => sum + (snapshot.get("authorizedAmountCents") ?? 0), 0);
    });
    expect(totalAuthorized).toBeLessThanOrEqual(30000);
  });
});
