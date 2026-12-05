import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { initializeTestEnvironment, type RulesTestEnvironment } from "@firebase/rules-unit-testing";
import { connectFirestoreEmulator, doc, getDoc, initializeFirestore, setDoc, updateDoc, writeBatch, type Firestore } from "firebase/firestore";
import { initializeApp, type FirebaseApp } from "firebase/app";
import { connectAuthEmulator, createUserWithEmailAndPassword, getAuth, signInWithEmailAndPassword, signOut } from "firebase/auth";
import { httpsCallable } from "firebase/functions";
import { readFileSync } from "node:fs";
import type { OrderPayment } from "../../types";

const holder = vi.hoisted(() => ({ db: null as any, app: null as any }));
vi.mock("./config", () => ({
  getFirebase: () => ({ app: holder.app, db: holder.db }),
  isFirebaseConfigured: () => true,
  FIREBASE_EMULATOR_ENABLED: true,
}));
import { applyIncidentEventTx, materializeInheritedDepositTx, openIncidentTx, registerOrderPayment } from "./firestoreData";
import { functionsInstance } from "./functions";

let env: RulesTestEnvironment;
type EmulatedClient = { app: FirebaseApp; uid: string; email: string; db: Firestore };
let owner: EmulatedClient;
let member: EmulatedClient;
const baseOrderId = `cancelled-refund-order-${Date.now()}`;

async function emulatedClientApp(name: string) {
  const app = initializeApp({
    projectId: "store-os-dev",
    apiKey: "demo-api-key",
    authDomain: "store-os-dev.firebaseapp.com",
  }, name);
  const auth = getAuth(app);
  connectAuthEmulator(auth, `http://${process.env.FIREBASE_AUTH_EMULATOR_HOST ?? "127.0.0.1:9099"}`, { disableWarnings: true });
  const email = `${name}@example.test`;
  const created = await createUserWithEmailAndPassword(auth, email, "password123");
  const db = initializeFirestore(app, { experimentalAutoDetectLongPolling: true });
  const [host, port] = (process.env.FIRESTORE_EMULATOR_HOST ?? "127.0.0.1:8080").split(":");
  connectFirestoreEmulator(db, host, Number(port));
  return { app, uid: created.user.uid, email, db };
}

function todayInMexico() {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Mexico_City", year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(new Date());
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function callRefund(params: Record<string, unknown>) {
  return httpsCallable(functionsInstance(), "refundCancelledOrder")(params);
}

function refund(id: string, amount: number, uid = owner.uid): OrderPayment {
  return {
    id,
    orderId: baseOrderId,
    storeId: "refund-store",
    date: todayInMexico(),
    method: "transfer",
    kind: "adjustment",
    amount: -amount,
    note: "Devolución confirmada con la clienta",
    createdAt: new Date().toISOString(),
    createdBy: uid,
  };
}

describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)("devoluciones de pedidos cancelados (callable)", () => {
  beforeAll(async () => {
    env = await initializeTestEnvironment({
      projectId: "store-os-dev",
      firestore: { rules: readFileSync("firestore.rules", "utf8") },
    });
    owner = await emulatedClientApp(`cancelled-refund-owner-${Date.now()}`);
    member = await emulatedClientApp(`cancelled-refund-member-${Date.now()}`);
    await env.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();
      await setDoc(doc(db, "adminStores/refund-store"), {
        ownerUid: owner.uid,
        memberUids: [owner.uid, member.uid],
      });
      await setDoc(doc(db, `orders/${baseOrderId}`), {
        storeId: "refund-store",
        orderStatus: "cancelled",
        items: [],
        deposit: 0,
        inheritedDepositMaterialized: true,
        paymentsReceivedCents: 10000,
        creditConsumedCents: 1000,
        incidents: [{
          id: "incident-refund-25",
          quantity: 1,
          resolution: { kind: "refund", refundOwedCents: 2500, refundUnitPriceCents: 2500 },
          events: [{ id: "refund-done", kind: "confirmed", detail: { refundExecutedCents: 2500 } }],
        }],
        paymentsRevision: 0,
        createdAt: "2026-11-01T10:00:00.000Z",
        updatedAt: "2026-11-01T10:00:00.000Z",
      });
      await setDoc(doc(db, `orders/${baseOrderId}/payments/received`), {
        id: "received",
        orderId: baseOrderId,
        storeId: "refund-store",
        date: "2026-11-01",
        method: "cash",
        kind: "payment",
        amount: 100,
        amountCents: 10000,
        createdAt: "2026-11-01T10:00:00.000Z",
        createdBy: owner.uid,
      });
    });
    holder.app = owner.app;
    holder.db = owner.db;
    // Connect the app's shared Functions instance to the configured emulator
    // before any direct callable assertion; this suite never targets cloud.
    functionsInstance();
  });

  afterAll(async () => {
    await env?.cleanup();
  });

  it("blocks an owner SDK batch that bypasses the incident and consumed-credit ceiling", async () => {
    const payment = refund("raw-owner-refund", 100);
    const orderRef = doc(owner.db, `orders/${baseOrderId}`);
    const batch = writeBatch(owner.db);
    batch.set(doc(owner.db, `orders/${baseOrderId}/payments/raw-owner-refund`), {
      ...payment, amountCents: -10000,
    });
    batch.update(orderRef, {
      paymentsReceivedCents: 0,
      lastPaymentId: payment.id,
      paymentsRevision: 1,
    });
    await expect(batch.commit()).rejects.toThrow();
    expect((await getDoc(orderRef)).data()?.paymentsReceivedCents).toBe(10000);
  });

  it("materializa el anticipo histórico parcial antes de permitir devolverlo", async () => {
    const orderId = `legacy-cancelled-refund-${Date.now()}`;
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), `orders/${orderId}`), {
        storeId: "refund-store",
        orderStatus: "cancelled",
        deposit: 500,
        items: [{ lineId: "legacy-line", productName: "Caja", quantity: 1, unitPrice: 810, subtotal: 810 }],
        paymentsRevision: 0,
        createdAt: "2026-11-01T10:00:00.000Z",
        updatedAt: "2026-11-01T10:00:00.000Z",
      });
    });

    const materialized = await materializeInheritedDepositTx({
      orderId,
      storeId: "refund-store",
      input: { method: "cash", date: "2026-11-01" },
      by: owner.uid,
    });
    expect(materialized.order).toMatchObject({ paymentsReceivedCents: 50000, inheritedDepositMaterialized: true });

    const payment = { ...refund("legacy-refund", 500), orderId };
    const result = await registerOrderPayment(payment);
    expect(result.order.paymentsReceivedCents).toBe(0);
    expect(result.payments.map(({ id }) => id)).toEqual(expect.arrayContaining(["inherited_deposit", "legacy-refund"]));
    expect((await getDoc(doc(owner.db, `orders/${orderId}`))).data()).toMatchObject({
      paymentsReceivedCents: 0,
      inheritedDepositMaterialized: true,
    });
  });

  it("materializa el anticipo pendiente sobre un acumulador que ya tenía cobros", async () => {
    const orderId = `legacy-cancelled-refund-with-payments-${Date.now()}`;
    await env.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();
      await setDoc(doc(db, `orders/${orderId}`), {
        storeId: "refund-store",
        orderStatus: "cancelled",
        deposit: 500,
        items: [{ lineId: "legacy-line", productName: "Caja", quantity: 1, unitPrice: 810, subtotal: 810 }],
        paymentsReceivedCents: 10000,
        lastPaymentId: "existing-charge",
        paymentsRevision: 1,
        createdAt: "2026-11-01T10:00:00.000Z",
        updatedAt: "2026-11-01T10:00:00.000Z",
      });
      await setDoc(doc(db, `orders/${orderId}/payments/existing-charge`), {
        id: "existing-charge",
        orderId,
        storeId: "refund-store",
        date: "2026-11-01",
        method: "cash",
        kind: "payment",
        amount: 100,
        amountCents: 10000,
        createdAt: "2026-11-01T10:00:00.000Z",
        createdBy: owner.uid,
      });
    });

    const materialized = await materializeInheritedDepositTx({
      orderId,
      storeId: "refund-store",
      input: { method: "cash", date: "2026-11-01" },
      by: owner.uid,
    });
    expect(materialized.order).toMatchObject({ paymentsReceivedCents: 60000, inheritedDepositMaterialized: true });

    const payment = { ...refund("legacy-refund-with-payments", 600), orderId };
    const result = await registerOrderPayment(payment);
    expect(result.order.paymentsReceivedCents).toBe(0);
    expect(result.payments.map(({ id }) => id)).toEqual(expect.arrayContaining([
      "existing-charge", "inherited_deposit", "legacy-refund-with-payments",
    ]));
  });

  it("rechaza el ID reservado del anticipo como identificador de devolución", async () => {
    const orderId = `legacy-cancelled-reserved-payment-id-${Date.now()}`;
    await signOut(getAuth(owner.app));
    await signInWithEmailAndPassword(getAuth(owner.app), owner.email, "password123");
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), `orders/${orderId}`), {
        storeId: "refund-store",
        orderStatus: "cancelled",
        deposit: 50,
        items: [{ lineId: "legacy-line", productName: "Caja", quantity: 1, unitPrice: 810, subtotal: 810 }],
        paymentsReceivedCents: 5000,
        lastPaymentId: "existing-charge",
        paymentsRevision: 1,
      });
    });

    await expect(callRefund({
      storeId: "refund-store",
      orderId,
      paymentId: "inherited_deposit",
      amountCents: 100,
      method: "transfer",
      date: todayInMexico(),
      note: "Intento con ID reservado",
    })).rejects.toMatchObject({ code: "functions/invalid-argument" });

    const order = await getDoc(doc(owner.db, `orders/${orderId}`));
    expect(order.data()).toMatchObject({ paymentsReceivedCents: 5000, lastPaymentId: "existing-charge" });
    expect(order.data()?.inheritedDepositMaterialized).toBeUndefined();
    expect((await getDoc(doc(owner.db, `orders/${orderId}/payments/inherited_deposit`))).exists()).toBe(false);
  });

  it("checks the fresh $65 ceiling, owner permission, idempotency, and the accumulator", async () => {
    holder.app = owner.app;
    holder.db = owner.db;
    await expect(registerOrderPayment(refund("excess-refund", 66))).rejects.toThrow(/hasta \$65\.00/);
    expect((await getDoc(doc(owner.db, `orders/${baseOrderId}`))).data()?.paymentsReceivedCents).toBe(10000);

    const intent = refund("owner-refund-65", 65);
    const saved = await registerOrderPayment(intent);
    expect(saved.payments.map(({ id }) => id)).toContain("owner-refund-65");
    expect(saved.order.paymentsReceivedCents).toBe(3500);
    const retry = await registerOrderPayment(intent);
    expect(retry.payments.filter(({ id }) => id === "owner-refund-65")).toHaveLength(1);
    expect((await getDoc(doc(owner.db, `orders/${baseOrderId}`))).data()).toMatchObject({
      paymentsReceivedCents: 3500,
      lastPaymentId: "owner-refund-65",
      paymentsRevision: 1,
    });

    await signOut(getAuth(owner.app));
    await signInWithEmailAndPassword(getAuth(owner.app), member.email, "password123");
    const memberAttempt = refund("member-refund", 1, member.uid);
    const memberResult = callRefund({
      storeId: memberAttempt.storeId,
      orderId: memberAttempt.orderId,
      paymentId: memberAttempt.id,
      amountCents: 100,
      method: memberAttempt.method,
      date: memberAttempt.date,
      note: memberAttempt.note,
    });
    try {
      await memberResult;
      throw new Error("La devolución de una integrante no debía aceptarse.");
    } catch (error) {
      const callError = error as { code?: string; message?: string };
      expect(callError.code, callError.message).toBe("functions/permission-denied");
    }
  });

  it("keeps the server-owned incident reserve after SDK edits to incidents", async () => {
    const orderId = `incident-reserve-tamper-${Date.now()}`;
    const orderRef = doc(owner.db, `orders/${orderId}`);
    const receiptRef = doc(owner.db, `orders/${orderId}/payments/over-refund`);
    await signOut(getAuth(owner.app));
    await signInWithEmailAndPassword(getAuth(owner.app), owner.email, "password123");
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), `orders/${orderId}`), {
        storeId: "refund-store",
        orderStatus: "cancelled",
        items: [],
        deposit: 0,
        inheritedDepositMaterialized: true,
        paymentsReceivedCents: 10000,
        creditConsumedCents: 0,
        paymentsRevision: 0,
        incidentRefundCommittedCents: 5000,
        incidents: [{
          id: "incident-reserve-50",
          quantity: 1,
          resolution: { kind: "refund", refundOwedCents: 5000, refundUnitPriceCents: 5000 },
          events: [{ id: "refund-reserved", kind: "confirmed", detail: { refundExecutedCents: 0 } }],
        }],
        createdAt: "2026-11-01T10:00:00.000Z",
        updatedAt: "2026-11-01T10:00:00.000Z",
      });
    });

    // The SDK may edit ordinary incident history. The financial commitment
    // has its own server-owned field and cannot be reduced by that edit.
    await updateDoc(orderRef, { incidents: [] });
    let reserveWriteAllowed = false;
    try {
      await updateDoc(orderRef, { incidentRefundCommittedCents: 0 });
      reserveWriteAllowed = true;
    } catch {
      // Only trusted Functions may change the reserve.
    }
    let ledgerWriteAllowed = false;
    try {
      await updateDoc(orderRef, { incidentRefundCommitments: {} });
      ledgerWriteAllowed = true;
    } catch {
      // The per-incident ledger is protected with the aggregate reserve.
    }

    let refundAccepted = false;
    try {
      await callRefund({
        storeId: "refund-store",
        orderId,
        paymentId: "over-refund",
        amountCents: 10000,
        method: "cash",
        date: todayInMexico(),
        note: "Intento que excede la reserva de la incidencia",
      });
      refundAccepted = true;
    } catch {
      // The full amount must remain unavailable while the $50 reserve exists.
    }

    expect({ reserveWriteAllowed, ledgerWriteAllowed, refundAccepted }).toEqual({
      reserveWriteAllowed: false,
      ledgerWriteAllowed: false,
      refundAccepted: false,
    });
    expect((await getDoc(orderRef)).data()).toMatchObject({
      paymentsReceivedCents: 10000,
      paymentsRevision: 0,
      incidentRefundCommittedCents: 5000,
      incidents: [],
    });
    expect((await getDoc(receiptRef)).exists()).toBe(false);

    const atomicOrderId = `${orderId}-atomic`;
    const atomicOrderRef = doc(owner.db, `orders/${atomicOrderId}`);
    const atomicReceiptRef = doc(owner.db, `orders/${atomicOrderId}/payments/atomic-over-refund`);
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), `orders/${atomicOrderId}`), {
        storeId: "refund-store", orderStatus: "cancelled", items: [], deposit: 0,
        inheritedDepositMaterialized: true, paymentsReceivedCents: 10000,
        creditConsumedCents: 0, paymentsRevision: 0, incidentRefundCommittedCents: 5000,
        incidents: [{ id: "atomic-incident", resolution: { kind: "refund", refundOwedCents: 5000 }, events: [] }],
      });
    });
    const maliciousBatch = writeBatch(owner.db);
    maliciousBatch.update(atomicOrderRef, { incidents: [], paymentsReceivedCents: 0, paymentsRevision: 1, lastPaymentId: "atomic-over-refund" });
    maliciousBatch.set(atomicReceiptRef, {
      id: "atomic-over-refund", orderId: atomicOrderId, storeId: "refund-store", createdBy: owner.uid,
      kind: "adjustment", amount: -100, amountCents: -10000, method: "cash", date: todayInMexico(),
      createdAt: new Date().toISOString(), note: "Intento atómico de liberar el compromiso",
    });
    await expect(maliciousBatch.commit()).rejects.toThrow();
    expect((await getDoc(atomicOrderRef)).data()).toMatchObject({
      paymentsReceivedCents: 10000, paymentsRevision: 0, incidentRefundCommittedCents: 5000,
      incidents: [{ id: "atomic-incident" }],
    });
    expect((await getDoc(atomicReceiptRef)).exists()).toBe(false);
  });

  it("freezes legacy cancelled incident evidence until a trusted refund snapshots the reserve", async () => {
    const orderId = `legacy-incident-reserve-${Date.now()}`;
    const orderRef = doc(owner.db, `orders/${orderId}`);
    const fullRefundRef = doc(owner.db, `orders/${orderId}/payments/legacy-over-refund`);
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), `orders/${orderId}`), {
        storeId: "refund-store",
        orderStatus: "cancelled",
        items: [],
        deposit: 0,
        inheritedDepositMaterialized: true,
        paymentsReceivedCents: 10000,
        creditConsumedCents: 0,
        paymentsRevision: 0,
        incidents: [{
          id: "legacy-reserve-50",
          quantity: 1,
          resolution: { kind: "refund", refundOwedCents: 5000, refundUnitPriceCents: 5000 },
          events: [{ id: "legacy-reserve-agreed", kind: "confirmed" }],
        }],
        createdAt: "2026-11-01T10:00:00.000Z",
        updatedAt: "2026-11-01T10:00:00.000Z",
      });
    });

    await signOut(getAuth(owner.app));
    await signInWithEmailAndPassword(getAuth(owner.app), member.email, "password123");
    await expect(updateDoc(orderRef, { incidents: [] })).rejects.toThrow();
    await signOut(getAuth(owner.app));
    await signInWithEmailAndPassword(getAuth(owner.app), owner.email, "password123");
    const overRefund = callRefund({
      storeId: "refund-store", orderId, paymentId: "legacy-over-refund", amountCents: 10000,
      method: "cash", date: todayInMexico(), note: "Intento mayor al compromiso heredado",
    });
    await expect(overRefund).rejects.toMatchObject({ code: "functions/failed-precondition" });
    expect((await getDoc(orderRef)).data()).toMatchObject({ paymentsReceivedCents: 10000, paymentsRevision: 0 });
    expect((await getDoc(fullRefundRef)).exists()).toBe(false);

    await callRefund({
      storeId: "refund-store", orderId, paymentId: "legacy-refund-50", amountCents: 5000,
      method: "cash", date: todayInMexico(), note: "Devolución dentro del saldo libre",
    });
    expect((await getDoc(orderRef)).data()).toMatchObject({
      paymentsReceivedCents: 5000,
      paymentsRevision: 1,
      incidentRefundCommittedCents: 5000,
      incidentRefundCommitments: { "legacy-reserve-50": 5000 },
    });

    await signOut(getAuth(owner.app));
    await signInWithEmailAndPassword(getAuth(owner.app), member.email, "password123");
    await updateDoc(orderRef, { incidents: [] });
    await signOut(getAuth(owner.app));
    await signInWithEmailAndPassword(getAuth(owner.app), owner.email, "password123");
    await expect(callRefund({
      storeId: "refund-store", orderId, paymentId: "legacy-refund-again", amountCents: 5000,
      method: "cash", date: todayInMexico(), note: "Intento de liberar la reserva restante",
    })).rejects.toMatchObject({ code: "functions/failed-precondition" });
    expect((await getDoc(orderRef)).data()).toMatchObject({ paymentsReceivedCents: 5000, paymentsRevision: 1, incidentRefundCommittedCents: 5000 });
    expect((await getDoc(doc(owner.db, `orders/${orderId}/payments/legacy-refund-again`))).exists()).toBe(false);

    const activeLegacyId = `${orderId}-active`;
    const activeLegacyRef = doc(owner.db, `orders/${activeLegacyId}`);
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), `orders/${activeLegacyId}`), {
        storeId: "refund-store", orderStatus: "confirmed", items: [], deposit: 0,
        paymentsReceivedCents: 10000, creditConsumedCents: 0, paymentsRevision: 0,
        incidents: [{ id: "active-legacy-reserve", resolution: { kind: "refund", refundOwedCents: 5000 }, events: [] }],
      });
    });
    await signOut(getAuth(owner.app));
    await signInWithEmailAndPassword(getAuth(owner.app), member.email, "password123");
    await expect(updateDoc(activeLegacyRef, { incidents: [] })).rejects.toThrow();
    expect((await getDoc(activeLegacyRef)).data()?.incidents).toHaveLength(1);
  });

  it("records an incident reserve through the trusted transaction before cancellation", async () => {
    const orderId = `trusted-incident-reserve-${Date.now()}`;
    const incidentId = `incident-${Date.now()}`;
    const orderRef = doc(owner.db, `orders/${orderId}`);
    const receiptRef = doc(owner.db, `orders/${orderId}/payments/over-refund`);
    await signOut(getAuth(owner.app));
    await signInWithEmailAndPassword(getAuth(owner.app), owner.email, "password123");
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), `orders/${orderId}`), {
        storeId: "refund-store",
        orderStatus: "confirmed",
        items: [{ lineId: "reserve-line", productName: "Collar QA", quantity: 1, unitPrice: 100, subtotal: 100 }],
        deposit: 0,
        inheritedDepositMaterialized: true,
        paymentsReceivedCents: 10000,
        creditConsumedCents: 0,
        paymentsRevision: 0,
        createdAt: "2026-11-01T10:00:00.000Z",
        updatedAt: "2026-11-01T10:00:00.000Z",
      });
    });

    await openIncidentTx({
      orderId,
      storeId: "refund-store",
      incident: {
        id: incidentId,
        productName: "Collar QA",
        quantity: 1,
        reason: "Pieza dañada",
        originalUnitPriceCents: 5000,
        events: [{ id: `${incidentId}-open`, at: new Date().toISOString(), by: owner.uid, kind: "opened" }],
      },
    });
    await applyIncidentEventTx({
      orderId,
      storeId: "refund-store",
      incidentId,
      event: { id: `${incidentId}-agreed`, at: new Date().toISOString(), by: owner.uid, kind: "resolution_agreed" },
      resolution: { kind: "refund", destination: "refund_pending" },
    });
    expect((await getDoc(orderRef)).data()).toMatchObject({
      incidentRefundCommittedCents: 5000,
      incidentRefundCommitments: { [incidentId]: 5000 },
    });

    await updateDoc(orderRef, { orderStatus: "cancelled" });
    await signOut(getAuth(owner.app));
    await signInWithEmailAndPassword(getAuth(owner.app), member.email, "password123");
    await updateDoc(orderRef, { incidents: [] });

    await signOut(getAuth(owner.app));
    await signInWithEmailAndPassword(getAuth(owner.app), owner.email, "password123");
    await expect(callRefund({
      storeId: "refund-store",
      orderId,
      paymentId: "over-refund",
      amountCents: 10000,
      method: "cash",
      date: todayInMexico(),
      note: "Intento que excede la reserva confiable",
    })).rejects.toMatchObject({ code: "functions/failed-precondition" });

    expect((await getDoc(orderRef)).data()).toMatchObject({
      paymentsReceivedCents: 10000,
      paymentsRevision: 0,
      incidentRefundCommittedCents: 5000,
      incidents: [],
    });
    expect((await getDoc(receiptRef)).exists()).toBe(false);
  });
});
