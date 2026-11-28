// #563 end-to-end against the REAL rules + auth emulators: a converted order
// is history. Every commercial/evidence transaction rejects it BEFORE writing
// (incidents, cobros, entregas, guardado, borrado, anticipo heredado, gastos
// y consumos), the rules lock `convertedToPointId` against client writes, and
// after all the rejected attempts the order document is byte-for-byte itself.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { initializeTestEnvironment, type RulesTestEnvironment } from "@firebase/rules-unit-testing";
import {
  connectAuthEmulator,
  createUserWithEmailAndPassword,
  getAuth,
  signInWithEmailAndPassword,
} from "firebase/auth";
import { connectFirestoreEmulator, deleteDoc, deleteField, doc, getDoc, initializeFirestore, setDoc, updateDoc } from "firebase/firestore";
import { initializeApp, type FirebaseApp } from "firebase/app";
import { readFileSync } from "node:fs";
import type { Order, OrderDelivery, OrderIncident, OrderPayment } from "../../types";

const holder = vi.hoisted(() => ({ db: null as any, auth: null as any }));
vi.mock("./config", () => ({
  getFirebase: () => ({ db: holder.db, auth: holder.auth }),
  isFirebaseConfigured: () => true,
  FIREBASE_EMULATOR_ENABLED: true,
}));
import {
  ConvertedOrderError,
  applyIncidentEventTx,
  assignExpenseTx,
  consumeSupplyTx,
  deleteOrderWithStockTx,
  materializeInheritedDepositTx,
  openIncidentTx,
  registerDeliveryTx,
  registerOrderPaymentTx,
  saveOrderWithStockTx,
} from "./firestoreData";

let env: RulesTestEnvironment;

const STORE = "c563-store";
const ORDER = "c563-conv";
const POINT = `${STORE}__mostrador`;
const NOW = "2026-11-21T12:00:00.000Z";

/** A client app connected to the auth/firestore emulators with the seeded
 * member signed in (same recipe as the #524/#560 suites). */
async function emulatedClientApp(name: string): Promise<{ app: FirebaseApp; uid: string }> {
  const app = initializeApp(
    { projectId: "store-os-dev", apiKey: "demo-api-key", authDomain: "store-os-dev.firebaseapp.com" },
    name
  );
  const auth = getAuth(app);
  connectAuthEmulator(auth, `http://${process.env.FIREBASE_AUTH_EMULATOR_HOST ?? "127.0.0.1:9099"}`, { disableWarnings: true });
  try {
    await createUserWithEmailAndPassword(auth, `${name}@example.test`, "password123");
  } catch {
    await signInWithEmailAndPassword(auth, `${name}@example.test`, "password123");
  }
  const db = initializeFirestore(app, { experimentalAutoDetectLongPolling: true });
  const [fsHost, fsPort] = (process.env.FIRESTORE_EMULATOR_HOST ?? "127.0.0.1:8080").split(":");
  connectFirestoreEmulator(db, fsHost, Number(fsPort));
  const uid = getAuth(app).currentUser!.uid;
  return { app, uid };
}

const convOrder = (): Order =>
  ({
    id: ORDER, storeId: STORE, customerId: "c563-clienta",
    items: [{ lineId: "L1", productId: "c563-p1", productName: "Anillo", quantity: 2, unitPrice: 100, subtotal: 200 }],
    convertedToPointId: POINT, convertedAt: NOW,
    deposit: 0, orderStatus: "confirmed", paymentStatus: "unpaid", revision: 1,
    createdAt: NOW, updatedAt: NOW,
  }) as unknown as Order;

describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)("candados del pedido convertido (#563)", () => {
  let operator: { app: FirebaseApp; uid: string };

  beforeAll(async () => {
    env = await initializeTestEnvironment({
      projectId: "store-os-dev",
      firestore: { rules: readFileSync("firestore.rules", "utf8") },
    });
    operator = await emulatedClientApp(`c563-op`);
    await env.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      await setDoc(doc(fs, "users/c563-user"), { role: "member" });
      await setDoc(doc(fs, `adminStores/${STORE}`), { ownerUid: "c563-user", memberUids: ["c563-user", operator.uid] });
      await setDoc(doc(fs, "products/c563-p1"), {
        storeId: STORE, name: "Anillo", sku: "QA-563-A", category: "jewelry",
        quantityOnHand: 10, price: 100, cost: 40, status: "draft", createdAt: "", updatedAt: "",
      });
      // El pedido YA convertido (el estado que #524 deja tras la conversión).
      await setDoc(doc(fs, `orders/${ORDER}`), {
        id: ORDER, storeId: STORE, customerId: "c563-clienta",
        items: [{ lineId: "L1", productId: "c563-p1", productName: "Anillo", quantity: 2, unitPrice: 100, subtotal: 200 }],
        convertedToPointId: POINT, convertedAt: NOW,
        deposit: 30, orderStatus: "confirmed", paymentStatus: "unpaid", revision: 1,
        incidents: [{
          id: "c563-i1", lineId: "L1", productId: "c563-p1", productName: "Anillo", quantity: 1,
          reason: "Piedra fallada", events: [{ id: "c563-e1", kind: "opened", at: NOW, by: "c563-user" }],
        }],
        createdAt: NOW, updatedAt: NOW,
      });
      await setDoc(doc(fs, `points/${POINT}`), { id: POINT, storeId: STORE, name: "Mostrador", active: true, createdAt: NOW, updatedAt: NOW });
      // Gasto y suministro para las vías de empaques.
      await setDoc(doc(fs, "expenses/c563-exp"), {
        id: "c563-exp", storeId: STORE, description: "Bolsas", amount: 100, createdAt: NOW, updatedAt: NOW,
      });
      await setDoc(doc(fs, "expenses/c563-sup"), {
        id: "c563-sup", storeId: STORE, description: "Cinta de regalo", amount: 90,
        supply: { quantityInitial: 10, consumptions: [] },
        createdAt: NOW, updatedAt: NOW,
      });
    });
    holder.db = env.authenticatedContext("c563-user").firestore();
    holder.auth = getAuth(operator.app); // registerDeliveryTx stamps the operator
  });

  afterAll(async () => {
    await env.cleanup();
  });

  const savedDoc = () => getDoc(doc(holder.db, `orders/${ORDER}`)).then((s) => s.data()!);

  it("abrir una incidencia se rechaza con la explicación de dónde se administra", async () => {
    await expect(
      openIncidentTx({
        orderId: ORDER, storeId: STORE,
        incident: {
          id: "c563-i2", productId: "c563-p1", productName: "Anillo", quantity: 1, reason: "Otro motivo",
          events: [{ id: "c563-e2", kind: "opened", at: NOW, by: "c563-user" }],
        } as OrderIncident,
      })
    ).rejects.toThrow(ConvertedOrderError);
    // El mensaje dice DÓNDE se administra (el criterio de la issue).
    await expect(
      openIncidentTx({
        orderId: ORDER, storeId: STORE,
        incident: {
          id: "c563-i2b", productId: "c563-p1", productName: "Anillo", quantity: 1, reason: "Otro motivo",
          events: [{ id: "c563-e2b", kind: "opened", at: NOW, by: "c563-user" }],
        } as OrderIncident,
      })
    ).rejects.toThrow(/se administra en Puntos de venta/);
  });

  it("aplicar un evento de incidencia existente también se rechaza", async () => {
    await expect(
      applyIncidentEventTx({
        orderId: ORDER, storeId: STORE, incidentId: "c563-i1",
        event: { id: "c563-e3", kind: "resolution_agreed", at: NOW, by: "c563-user" },
      })
    ).rejects.toThrow(ConvertedOrderError);
  });

  it("registrar un cobro se rechaza antes de tocar dinero", async () => {
    const payment: OrderPayment = {
      id: "c563-pay1", orderId: ORDER, storeId: STORE, date: "2026-11-22",
      method: "cash", kind: "payment", amount: 50, createdAt: NOW, createdBy: "c563-user",
    };
    await expect(registerOrderPaymentTx(payment)).rejects.toThrow(ConvertedOrderError);
    const payments = await getDoc(doc(holder.db, `orders/${ORDER}`));
    expect((payments.data()!.paymentsReceivedCents ?? undefined)).toBeUndefined();
  });

  it("registrar una entrega se rechaza", async () => {
    const delivery = {
      id: "c563-dev1", orderId: ORDER, storeId: STORE, deliveredAt: "2026-11-22",
      recordedAt: NOW, by: "c563-user", lines: [{ productId: "c563-p1", quantity: 1 }],
    } as OrderDelivery;
    await expect(registerDeliveryTx({ orderId: ORDER, storeId: STORE, delivery })).rejects.toThrow(ConvertedOrderError);
  });

  it("el guardado ordinario se rechaza (el vínculo con el punto no se pierde)", async () => {
    const before = await savedDoc();
    await expect(
      saveOrderWithStockTx({ uid: "c563-user" } as never, { ...convOrder(), notes: "edición" }, before.revision, "c563-mut-save")
    ).rejects.toThrow(ConvertedOrderError);
  });

  it("borrar el pedido se rechaza (las evidencias del punto quedarían sueltas)", async () => {
    const before = await savedDoc();
    await expect(deleteOrderWithStockTx({ uid: "c563-user" } as never, ORDER, before.revision)).rejects.toThrow(ConvertedOrderError);
  });

  it("materializar el anticipo heredado se rechaza", async () => {
    await expect(
      materializeInheritedDepositTx({ orderId: ORDER, storeId: STORE, input: { method: "cash", date: "2026-11-22" }, by: "c563-user" })
    ).rejects.toThrow(ConvertedOrderError);
  });

  it("asignar un gasto de venta al pedido se rechaza", async () => {
    await expect(
      assignExpenseTx({
        expenseId: "c563-exp", storeId: STORE,
        assignment: { id: "c563-asg1", at: NOW, by: "c563-user", amountCents: 5000, target: { kind: "order", orderId: ORDER } } as never,
      })
    ).rejects.toThrow(ConvertedOrderError);
    const expense = (await getDoc(doc(holder.db, "expenses/c563-exp"))).data()!;
    expect(expense.assignments ?? []).toHaveLength(0);
  });

  it("consumir un suministro cargándolo al pedido se rechaza", async () => {
    await expect(
      consumeSupplyTx({
        expenseId: "c563-sup", storeId: STORE,
        consumption: { id: "c563-con1", at: NOW, by: "c563-user", quantity: 1, orderId: ORDER },
      })
    ).rejects.toThrow(ConvertedOrderError);
    const stash = (await getDoc(doc(holder.db, "expenses/c563-sup"))).data()!;
    expect(stash.supply.consumptions).toHaveLength(0);
  });

  it("tras todos los intentos, el documento quedó exactamente igual (sin efectos parciales)", async () => {
    const after = await savedDoc();
    expect(after.items).toHaveLength(1);
    expect(after.items[0].quantity).toBe(2);
    expect(after.convertedToPointId).toBe(POINT);
    expect(after.revision).toBe(1);
    expect(after.incidents).toHaveLength(1);
    expect(after.saleExpenses ?? []).toHaveLength(0);
    expect("paymentsReceivedCents" in after).toBe(false);
  });

  describe("reglas: convertedToPointId es territorio del callable", () => {
    it("el cliente no puede quitarlo ni cambiarlo; la creación con él se niega; el borrado se niega", async () => {
      const ctx = env.authenticatedContext("c563-user");
      const fs = ctx.firestore();
      const ref = doc(fs, `orders/${ORDER}`);
      const base = (await getDoc(ref)).data()!;
      // Quitar el vínculo → negado (deleteField es la remoción real).
      await expect(updateDoc(ref, { convertedToPointId: deleteField() })).rejects.toThrow(/permission/i);
      // Cambiarlo → negado.
      await expect(updateDoc(ref, { convertedToPointId: `${STORE}__otra` })).rejects.toThrow(/permission/i);
      // Crear un pedido ya convertido → negado.
      await expect(
        setDoc(doc(fs, "orders/c563-fake"), { ...base, id: "c563-fake", convertedToPointId: `${STORE}__fake` })
      ).rejects.toThrow(/permission/i);
      // Borrar el convertido → negado.
      await expect(deleteDoc(ref)).rejects.toThrow(/permission/i);
    });

    it("una escritura legítima que lo lleva VERBATIM sigue pasando (el cerrojo no rompe acarreos)", async () => {
      const ctx = env.authenticatedContext("c563-user");
      const fs = ctx.firestore();
      const ref = doc(fs, `orders/${ORDER}`);
      const base = (await getDoc(ref)).data()!;
      await expect(updateDoc(ref, { ...base, notes: "acarreo verbatim" })).resolves.toBeUndefined();
    });
  });
});
