// @vitest-environment node
// #610 — the trusted callables must demand a VERIFIED token email before
// treating one of PLATFORM_ADMIN_EMAILS as the platform, mirroring
// firestore.rules' super_admin condition (hasVerifiedEmail). One shared
// suite walks every callable family: an UNVERIFIED account claiming the
// platform address gets permission-denied (it falls to plain membership),
// the same account VERIFIED gets past the gate (a non-permission error
// from the deeper store/point checks proves the platform path opened).
import { beforeAll, afterAll, describe, expect, it } from "vitest";
import { initializeTestEnvironment, type RulesTestEnvironment } from "@firebase/rules-unit-testing";
import { initializeApp, deleteApp, type FirebaseApp } from "firebase/app";
import {
  connectAuthEmulator,
  createUserWithEmailAndPassword,
  getAuth,
  signInWithEmailAndPassword,
} from "firebase/auth";
import { connectFunctionsEmulator, getFunctions, httpsCallable } from "firebase/functions";
import { getApps, initializeApp as initAdminApp } from "firebase-admin/app";
import { getAuth as getAdminAuth } from "firebase-admin/auth";
import { readFileSync } from "node:fs";

const AUTH_HOST = process.env.FIREBASE_AUTH_EMULATOR_HOST ?? "127.0.0.1:9099";
const [FN_HOST, FN_PORT] = (process.env.FUNCTIONS_EMULATOR_HOST ?? "127.0.0.1:5001").split(":");
const PLATFORM_EMAIL = "admin@store.os";
const PLATFORM_PASSWORD = "platform-610";
// A store the platform account does NOT belong to: only the platform path
// can get through its operator gate.
const STORE = "st610-ajena";
const POINT = `${STORE}__mostrador`;

const FAMILIES: Array<{ label: string; call: string; data: Record<string, unknown> }> = [
  {
    label: "applyCredit",
    call: "applyCredit",
    data: { storeId: STORE, fromOrderId: "o-1", toOrderId: "o-2", intentId: "i-610-a", amountCents: 100 },
  },
  {
    label: "convertOrderToFirstSurtido",
    call: "convertOrderToFirstSurtido",
    data: { storeId: STORE, pointId: POINT, orderId: "o-1", physicalDate: "2026-11-01", intentId: "i-610-b" },
  },
  {
    label: "registerPointCut",
    call: "registerPointCut",
    data: {
      storeId: STORE, pointId: POINT, intentId: "i-610-c", effectiveDate: "2026-11-01", commissionRate: 0.2,
      lines: [{ productId: "p1", markedPriceCents: 1000, soldQty: 1 }], writeOffs: [],
    },
  },
  {
    label: "withdrawFromPoint",
    call: "withdrawFromPoint",
    data: { storeId: STORE, pointId: POINT, intentId: "i-610-d", lines: [{ productId: "p1", qty: 1 }] },
  },
  {
    label: "deliverPointExhibitors",
    call: "deliverPointExhibitors",
    data: {
      storeId: STORE, pointId: POINT, intentId: "i-610-e", physicalDate: "2026-11-01", opening: false,
      lines: [{ name: "Tabla plegable", quantity: 1 }],
    },
  },
  {
    label: "savePointIdentity",
    call: "savePointIdentity",
    data: { action: "create", storeId: STORE, pointId: POINT, name: "Mostrador seis diez" },
  },
  {
    label: "refundCancelledOrder",
    call: "refundCancelledOrder",
    data: { storeId: STORE, orderId: "refund-order-610", paymentId: "refund-610", amountCents: 100, method: "cash", date: new Date().toISOString().slice(0, 10), note: "Prueba de autorización" },
  },
];

let env: RulesTestEnvironment;
let app: FirebaseApp;

async function callFn(name: string, data: Record<string, unknown>) {
  return await httpsCallable(getFunctions(app, "us-east1"), name)(data);
}

/** Flips emailVerified via the Admin SDK (the identitytoolkit REST ignores
 * the field on the emulator), then re-mints the session so the fresh
 * idToken carries the claim the callable reads. */
async function setEmailVerified(verified: boolean) {
  const adminApp = getApps().find((a) => a.name === "plat-610-admin") ??
    initAdminApp({ projectId: "store-os-dev" }, "plat-610-admin");
  await getAdminAuth(adminApp).updateUser(getAuth(app).currentUser!.uid, { emailVerified: verified });
  await signInWithEmailAndPassword(getAuth(app), PLATFORM_EMAIL, PLATFORM_PASSWORD);
}

describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)("#610 callables de confianza exigen correo verificado a la plataforma", () => {
  beforeAll(async () => {
    env = await initializeTestEnvironment({
      projectId: "store-os-dev",
      firestore: { rules: readFileSync("firestore.rules", "utf8") },
    });
    await env.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      await fs.collection("adminStores").doc(STORE).set({ ownerUid: "otra-persona", memberUids: ["otra-persona"] });
      await fs.collection("orders").doc("refund-order-610").set({
        storeId: STORE, orderStatus: "cancelled", paymentsReceivedCents: 10000,
        creditConsumedCents: 0, paymentsRevision: 0, incidents: [],
      });
    });
    app = initializeApp(
      { projectId: "store-os-dev", apiKey: "demo-api-key", authDomain: "store-os-dev.firebaseapp.com" },
      `plat-610-${Date.now()}`
    );
    const auth = getAuth(app);
    connectAuthEmulator(auth, `http://${AUTH_HOST}`, { disableWarnings: true });
    connectFunctionsEmulator(getFunctions(app, "us-east1"), FN_HOST, Number(FN_PORT));
    // The emulator keeps users for as long as it runs: sign in if a previous
    // suite already created the platform account.
    try {
      await signInWithEmailAndPassword(auth, PLATFORM_EMAIL, PLATFORM_PASSWORD);
    } catch {
      await createUserWithEmailAndPassword(auth, PLATFORM_EMAIL, PLATFORM_PASSWORD);
    }
  });

  afterAll(async () => {
    await deleteApp(app).catch(() => undefined);
    await env?.cleanup();
  });

  it("sin verificar, el correo de la plataforma NO abre la puerta: permission-denied en cada familia", async () => {
    for (const family of FAMILIES) {
      const error = await callFn(family.call, family.data).then(
        () => null,
        (e: { code?: string }) => e
      );
      expect(error, family.label).not.toBeNull();
      expect(error!.code, family.label).toBe("functions/permission-denied");
    }
  });

  it("verificado, el mismo correo pasa la compuerta de plataforma (el error siguiente ya no es de permisos)", async () => {
    await setEmailVerified(true);
    for (const family of FAMILIES) {
      const error = await callFn(family.call, { ...family.data, intentId: family.data.intentId ? `${family.data.intentId}-v` : undefined }).then(
        () => null,
        (e: { code?: string }) => e
      );
      // The gate opened: whatever comes next (a missing order “pertenece a
      // otra tienda”, an empty shelf…) is a business validation, never the
      // operator-gate refusal.
      expect(String((error as { message?: string } | null)?.message ?? ""), family.label)
        .not.toContain("No tienes acceso a esta tienda");
    }
  });

  it("reconoce aliases Gmail canonizados como super_admin en la callable de devolución", async () => {
    const aliasApp = initializeApp(
      { projectId: "store-os-dev", apiKey: "demo-api-key", authDomain: "store-os-dev.firebaseapp.com" },
      `plat-610-alias-${Date.now()}`
    );
    const aliasAuth = getAuth(aliasApp);
    connectAuthEmulator(aliasAuth, `http://${AUTH_HOST}`, { disableWarnings: true });
    connectFunctionsEmulator(getFunctions(aliasApp, "us-east1"), FN_HOST, Number(FN_PORT));
    const email = "i.malvaroglez@googlemail.com";
    const credential = await createUserWithEmailAndPassword(aliasAuth, email, "platform-alias-610");
    const adminApp = getApps().find((a) => a.name === "plat-610-admin") ??
      initAdminApp({ projectId: "store-os-dev" }, "plat-610-admin");
    await getAdminAuth(adminApp).updateUser(credential.user.uid, { emailVerified: true });
    await signInWithEmailAndPassword(aliasAuth, email, "platform-alias-610");

    const refundFamily = FAMILIES.find((family) => family.call === "refundCancelledOrder")!;
    const error = await httpsCallable(getFunctions(aliasApp, "us-east1"), "refundCancelledOrder")({
      ...refundFamily.data, paymentId: "refund-alias-610",
    })
      .then(() => null, (value: { code?: string }) => value);

    expect(error).toBeNull();
    await deleteApp(aliasApp);
  });

  it("una dueña con sesión normal sigue operando su tienda (regresión de member/owner)", async () => {
    await setEmailVerified(false);
    const owner = initializeApp(
      { projectId: "store-os-dev", apiKey: "demo-api-key", authDomain: "store-os-dev.firebaseapp.com" },
      `owner-610-${Date.now()}`
    );
    try {
      const auth = getAuth(owner);
      connectAuthEmulator(auth, `http://${AUTH_HOST}`, { disableWarnings: true });
      connectFunctionsEmulator(getFunctions(owner, "us-east1"), FN_HOST, Number(FN_PORT));
      const created = await createUserWithEmailAndPassword(auth, `owner-610-${Date.now()}@example.test`, "password123");
      await env.withSecurityRulesDisabled(async (ctx) => {
        await ctx.firestore().collection("adminStores").doc(STORE).set({
          ownerUid: created.user.uid,
          memberUids: ["otra-persona", created.user.uid],
        });
      });
      const error = await httpsCallable(getFunctions(owner, "us-east1"), "registerPointCut")({
        storeId: STORE, pointId: POINT, intentId: "i-610-owner", effectiveDate: "2026-11-01", commissionRate: 0.2,
        lines: [{ productId: "p1", markedPriceCents: 1000, soldQty: 1 }], writeOffs: [],
      }).then(
        () => null,
        (e: { code?: string }) => e
      );
      // The owner passes the gate too: whatever refusal comes next is a
      // business validation (missing shelf…), never the access gate.
      expect(String((error as { message?: string } | null)?.message ?? ""))
        .not.toContain("No tienes acceso a esta tienda");
    } finally {
      await deleteApp(owner).catch(() => undefined);
      // Leave the platform store foreign to the platform account again.
      await env.withSecurityRulesDisabled(async (ctx) => {
        await ctx.firestore().collection("adminStores").doc(STORE).set({ ownerUid: "otra-persona", memberUids: ["otra-persona"] });
      });
    }
  });
});
