// #524 — "Usar como surtido inicial" end-to-end against the REAL rules +
// auth + functions emulators. The rules deny every client write to the
// point evidence, so this suite drives the trusted convertOrderToFirstSurtido
// callable exactly as production would: a real Auth-emulator member of the
// seeded store signs in, the callable authenticates that identity, and the
// conversion (order link + entries + operation evidence) lands atomically.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { initializeTestEnvironment, type RulesTestEnvironment } from "@firebase/rules-unit-testing";
import { connectFirestoreEmulator, doc, getDoc, getFirestore, initializeFirestore, setDoc } from "firebase/firestore";
import { initializeApp, type FirebaseApp } from "firebase/app";
import { connectAuthEmulator, createUserWithEmailAndPassword, getAuth } from "firebase/auth";
import { connectFunctionsEmulator, getFunctions, httpsCallable } from "firebase/functions";
import { readFileSync } from "node:fs";
import { registerDeliveryTx } from "./firestoreData";

const holder = vi.hoisted(() => ({ db: null as any, uid: null as string | null }));
vi.mock("./config", () => ({
  getFirebase: () => ({ db: holder.db, auth: { currentUser: { uid: holder.uid } } }),
  isFirebaseConfigured: () => true,
  FIREBASE_EMULATOR_ENABLED: true,
}));

let env: RulesTestEnvironment;

async function emulatedClientApp(name: string): Promise<{ app: FirebaseApp; uid: string }> {
  const app = initializeApp(
    { projectId: "store-os-dev", apiKey: "demo-api-key", authDomain: "store-os-dev.firebaseapp.com" },
    name
  );
  const auth = getAuth(app);
  connectAuthEmulator(auth, `http://${process.env.FIREBASE_AUTH_EMULATOR_HOST ?? "127.0.0.1:9099"}`, { disableWarnings: true });
  const created = await createUserWithEmailAndPassword(auth, `${name}-${Date.now()}@example.test`, "password123");
  const db = initializeFirestore(app, { experimentalAutoDetectLongPolling: true });
  const [fsHost, fsPort] = (process.env.FIRESTORE_EMULATOR_HOST ?? "127.0.0.1:8080").split(":");
  connectFirestoreEmulator(db, fsHost, Number(fsPort));
  return { app, uid: created.user.uid };
}

const NOW = "2026-11-21T12:00:00.000Z";

const orderDoc = (id: string, extra: Record<string, unknown> = {}) => ({
  storeId: "pt-store",
  customerId: "pt-clienta",
  items: [
    { productName: "Perfume Chanel Chance 100 ml", productId: "p1", quantity: 2, unitPrice: 950, subtotal: 1900, cost: 400, lineId: `${id}_L0` },
    { productName: "Cartera de piel", productId: "p2", variantId: "v-cafe", variantColor: "Café", quantity: 3, unitPrice: 680, subtotal: 2040, cost: 300, lineId: `${id}_L1` },
  ],
  deposit: 0,
  orderStatus: "confirmed",
  paymentStatus: "unpaid",
  createdAt: NOW,
  updatedAt: NOW,
  ...extra,
});

describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)("#524 conversión «Usar como surtido inicial» (callable)", () => {
  let operator: { app: FirebaseApp; uid: string };
  let outsider: { app: FirebaseApp; uid: string };

  async function convert(app: FirebaseApp, data: Record<string, unknown>) {
    const fns = getFunctions(app, "us-east1");
    const [fnHost, fnPort] = (process.env.FUNCTIONS_EMULATOR_HOST ?? "127.0.0.1:5001").split(":");
    connectFunctionsEmulator(fns, fnHost, Number(fnPort));
    return httpsCallable(fns, "convertOrderToFirstSurtido")(data);
  }

  beforeAll(async () => {
    env = await initializeTestEnvironment({
      projectId: "store-os-dev",
      firestore: { rules: readFileSync("firestore.rules", "utf8") },
    });
    operator = await emulatedClientApp(`pt-op-${Date.now()}`);
    outsider = await emulatedClientApp(`pt-out-${Date.now()}`);
    await env.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      await setDoc(doc(fs, "users/tx-user"), { role: "member" });
      await setDoc(doc(fs, "adminStores/pt-store"), { ownerUid: "tx-user", memberUids: ["tx-user", operator.uid] });
      await setDoc(doc(fs, "products/p1"), {
        storeId: "pt-store", name: "Perfume Chanel Chance 100 ml", category: "perfume",
        quantityOnHand: 4, cost: 400, isPublic: true, createdAt: NOW, updatedAt: NOW,
      });
      await setDoc(doc(fs, "products/p2"), {
        storeId: "pt-store", name: "Cartera de piel", category: "other",
        variants: [{ id: "v-cafe", color: "Café", quantityOnHand: 3, createdAt: NOW, updatedAt: NOW }],
        isPublic: true, createdAt: NOW, updatedAt: NOW,
      });
      await setDoc(doc(fs, "points/pt-store__mostrador"), {
        id: "pt-store__mostrador", storeId: "pt-store", name: "Mostrador centro", active: true,
        createdAt: NOW, updatedAt: NOW,
      });
      await setDoc(doc(fs, "orders/order-ok"), orderDoc("order-ok"));
      await setDoc(doc(fs, "orders/order-paid"), orderDoc("order-paid", { paymentsReceivedCents: 5000 }));
      await setDoc(doc(fs, "orders/order-clean2"), orderDoc("order-clean2"));
      await setDoc(doc(fs, "orders/order-noline"), orderDoc("order-noline", {
        items: [{ productName: "Regalo suelto", quantity: 1, unitPrice: 100, subtotal: 100 }],
      }));
      // #568: entregas completa y parcial para el escenario del PO.
      await setDoc(doc(fs, "orders/order-entregado"), orderDoc("order-entregado", {
        deliveries: [
          {
            id: "dev-full", orderId: "order-entregado", storeId: "pt-store",
            deliveredAt: "2026-11-20", recordedAt: NOW, by: "tx-user",
            lines: [
              { productId: "p1", quantity: 2 },
              { productId: "p2", variantId: "v-cafe", quantity: 3 },
            ],
          },
        ],
      }));
      await setDoc(doc(fs, "orders/order-parcial"), orderDoc("order-parcial", {
        deliveries: [
          {
            id: "dev-half", orderId: "order-parcial", storeId: "pt-store",
            deliveredAt: "2026-11-20", recordedAt: NOW, by: "tx-user",
            lines: [{ productId: "p1", quantity: 1 }],
          },
        ],
      }));
      await setDoc(doc(fs, "closes/pt-store__2026-10__v1"), {
        id: "pt-store__2026-10__v1", storeId: "pt-store", period: "2026-10",
        authorizedByUid: "tx-user", authorizedAt: "2026-11-01T12:00:00.000Z", version: 1,
      });
      await setDoc(doc(fs, "orders/order-delivery-closed"), orderDoc("order-delivery-closed", {
        orderStatus: "delivered",
        deliveries: [{
          id: "dev-closed", orderId: "order-delivery-closed", storeId: "pt-store",
          deliveredAt: "2026-10-14", recordedAt: NOW, by: "tx-user",
          lines: [{ productId: "p1", quantity: 2 }, { productId: "p2", variantId: "v-cafe", quantity: 3 }],
        }],
      }));
      await setDoc(doc(fs, "points/pt-store__closed-period"), {
        id: "pt-store__closed-period", storeId: "pt-store", name: "Vitrina cierre", active: true,
        createdAt: NOW, updatedAt: NOW,
      });
      await setDoc(doc(fs, "points/pt-store__vitrina"), {
        id: "pt-store__vitrina", storeId: "pt-store", name: "Vitrina sur", active: true,
        createdAt: NOW, updatedAt: NOW,
      });
      // #568 (contrato 28-nov): the obligatory regression starts from the
      // NORMAL Pedidos flow — a confirmed order with NO deliveries yet.
      await setDoc(doc(fs, "orders/order-flujo"), orderDoc("order-flujo"));
      await setDoc(doc(fs, "points/pt-store__fluja"), {
        id: "pt-store__fluja", storeId: "pt-store", name: "Vitrina recepción", active: true,
        createdAt: NOW, updatedAt: NOW,
      });
    });
    // The delivery writer must run AS the operator the event is signed by
    // (rules: entry.by == request.auth.uid) — same person as the conversion.
    holder.db = env.authenticatedContext(operator.uid).firestore();
    holder.uid = operator.uid;
  });
  afterAll(async () => {
    await env?.cleanup();
  });

  it("convierte un pedido confirmado: entradas exactas, vínculo y evidencia; el almacén no vuelve a descontar", async () => {
    const res = await convert(operator.app, {
      storeId: "pt-store", pointId: "pt-store__mostrador", orderId: "order-ok",
      physicalDate: "2026-11-21", intentId: "int-1",
    });
    expect(res.data).toMatchObject({ converted: true, entryCount: 2, units: 5 });

    const order = (await getDoc(doc(holder.db, "orders/order-ok"))).data()!;
    expect(order.convertedToPointId).toBe("pt-store__mostrador");
    expect(typeof order.revision === "number").toBe(true);

    const perfume = (await getDoc(doc(holder.db, "pointEntries/pe_int-1_0"))).data()!;
    expect(perfume).toMatchObject({
      storeId: "pt-store", pointId: "pt-store__mostrador", productId: "p1",
      entryDate: "2026-11-21", quantity: 2, consumedQty: 0, markedPriceCents: 95000,
      unitCostCents: 40000, originOrderId: "order-ok",
    });
    const cartera = (await getDoc(doc(holder.db, "pointEntries/pe_int-1_1"))).data()!;
    expect(cartera).toMatchObject({ productId: "p2", variantId: "v-cafe", quantity: 3, markedPriceCents: 68000, unitCostCents: 30000 });

    const op = (await getDoc(doc(holder.db, "pointOperations/conv_int-1"))).data()!;
    expect(op).toMatchObject({ kind: "first_surtido", orderId: "order-ok", physicalDate: "2026-11-21", entryCount: 2, units: 5 });
    expect(op.confirmedBy).toBe(operator.uid);

    // El almacén no vuelve a descontar: los documentos de producto no cambian.
    const p1 = (await getDoc(doc(holder.db, "products/p1"))).data()!;
    expect(p1.quantityOnHand).toBe(4);
    const p2 = (await getDoc(doc(holder.db, "products/p2"))).data()!;
    expect(p2.variants[0].quantityOnHand).toBe(3);
  });

  it("reintentar el MISMO intento no duplica nada y reporta ya convertido", async () => {
    const res = await convert(operator.app, {
      storeId: "pt-store", pointId: "pt-store__mostrador", orderId: "order-ok",
      physicalDate: "2026-11-21", intentId: "int-1",
    });
    expect(res.data).toMatchObject({ converted: false, alreadyConverted: true });
    const order = (await getDoc(doc(holder.db, "orders/order-ok"))).data()!;
    expect(order.convertedToPointId).toBe("pt-store__mostrador");
    // Mismas entradas, sin duplicados.
    expect((await getDoc(doc(holder.db, "pointEntries/pe_int-1_0"))).exists()).toBe(true);
  });

  it("un intento DISTINTO sobre el pedido ya convertido se rechaza", async () => {
    await expect(convert(operator.app, {
      storeId: "pt-store", pointId: "pt-store__mostrador", orderId: "order-ok",
      physicalDate: "2026-11-21", intentId: "int-2",
    })).rejects.toThrow(/una vez/i);
  });

  it("un pedido con cobros no se convierte y no queda rastro", async () => {
    await expect(convert(operator.app, {
      storeId: "pt-store", pointId: "pt-store__mostrador", orderId: "order-paid",
      physicalDate: "2026-11-21", intentId: "int-3",
    })).rejects.toThrow(/cobro/i);
    const order = (await getDoc(doc(holder.db, "orders/order-paid"))).data()!;
    expect(order.convertedToPointId).toBeUndefined();
    expect((await getDoc(doc(holder.db, "pointOperations/conv_int-3"))).exists()).toBe(false);
  });

  it("una línea sin producto identificable detiene la conversión", async () => {
    await expect(convert(operator.app, {
      storeId: "pt-store", pointId: "pt-store__mostrador", orderId: "order-noline",
      physicalDate: "2026-11-21", intentId: "int-4",
    })).rejects.toThrow(/producto/i);
  });

  it("una operadora ajena a la tienda no puede convertir", async () => {
    await expect(convert(outsider.app, {
      storeId: "pt-store", pointId: "pt-store__mostrador", orderId: "order-ok",
      physicalDate: "2026-11-21", intentId: "int-5",
    })).rejects.toThrow();
  });

  it("#568: entrega PARCIAL se rechaza con la salida (registrar primero; piezas no llegadas = Producto)", async () => {
    await expect(
      convert(operator.app, {
        storeId: "pt-store", pointId: "pt-store__vitrina", orderId: "order-parcial",
        physicalDate: "2026-11-21", intentId: "int-parcial",
      })
    ).rejects.toThrow(/4 piezas por registrar su entrega/);
    const order = (await getDoc(doc(holder.db, "orders/order-parcial"))).data()!;
    expect(order.convertedToPointId).toBeUndefined();
  });

  it("#568 QA: una entrega en mes cerrado no puede convertirse retroactivamente", async () => {
    await expect(convert(operator.app, {
      storeId: "pt-store", pointId: "pt-store__closed-period", orderId: "order-delivery-closed",
      physicalDate: "2026-11-21", intentId: "int-delivery-closed", piecesStayedAtPoint: true,
    })).rejects.toThrow(/mes (ya )?está cerrado y autorizado/i);
    const order = (await getDoc(doc(holder.db, "orders/order-delivery-closed"))).data()!;
    expect(order.convertedToPointId).toBeUndefined();
    expect((await getDoc(doc(holder.db, "pointOperations/conv_int-delivery-closed"))).exists()).toBe(false);
    expect((await getDoc(doc(holder.db, "pointEntries/pe_int-delivery-closed_0"))).exists()).toBe(false);
  });

  it("#568: entrega COMPLETA convierte — cada pieza una sola vez y el historial se conserva", async () => {
    const before = {
      p1: (await getDoc(doc(holder.db, "products/p1"))).data()!.quantityOnHand,
      cafe: (await getDoc(doc(holder.db, "products/p2"))).data()!.variants[0].quantityOnHand,
    };
    const res = await convert(operator.app, {
      storeId: "pt-store", pointId: "pt-store__vitrina", orderId: "order-entregado",
      physicalDate: "2026-11-21", intentId: "int-entregado", piecesStayedAtPoint: true,
    });
    expect(res.data).toMatchObject({ converted: true, entryCount: 2, units: 5 });

    // El vínculo y el historial de entregas quedan INTACTOS en el pedido.
    const order = (await getDoc(doc(holder.db, "orders/order-entregado"))).data()!;
    expect(order.convertedToPointId).toBe("pt-store__vitrina");
    expect(order.deliveries).toHaveLength(1);
    expect(order.deliveries[0].lines).toEqual([
      { productId: "p1", quantity: 2 },
      { productId: "p2", variantId: "v-cafe", quantity: 3 },
    ]);

    // Cada pieza se cuenta UNA sola vez: entradas completas (5) y el almacén
    // sin cambios (la reserva se transfiere, no se descuenta dos veces).
    const entries = (await getDoc(doc(holder.db, `pointEntries/pe_int-entregado_0`))).data()!;
    const entries2 = (await getDoc(doc(holder.db, `pointEntries/pe_int-entregado_1`))).data()!;
    expect(entries).toMatchObject({ productId: "p1", quantity: 2, originOrderId: "order-entregado" });
    expect(entries2).toMatchObject({ productId: "p2", variantId: "v-cafe", quantity: 3, originOrderId: "order-entregado" });
    expect((await getDoc(doc(holder.db, "products/p1"))).data()!.quantityOnHand).toBe(before.p1);
    expect((await getDoc(doc(holder.db, "products/p2"))).data()!.variants[0].quantityOnHand).toBe(before.cafe);
  });

  it("#524 guarda (dictamen de código): un punto con entradas rechaza la conversión con mensaje de operadora", async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "points/pt-store__ocupado"), {
        id: "pt-store__ocupado", storeId: "pt-store", name: "Mostrador ocupado", active: true,
        createdAt: NOW, updatedAt: NOW,
      });
      await setDoc(doc(ctx.firestore(), "pointEntries/pe-previa"), {
        id: "pe-previa", storeId: "pt-store", pointId: "pt-store__ocupado", productId: "p1",
        productName: "Perfume", entryDate: "2026-11-20", quantity: 1, consumedQty: 0, markedPriceCents: 95000,
        createdAt: NOW, updatedAt: NOW,
      });
    });
    await expect(convert(operator.app, {
      storeId: "pt-store", pointId: "pt-store__ocupado", orderId: "order-clean2",
      physicalDate: "2026-11-21", intentId: "guard-1",
    })).rejects.toThrow(/vac[ií]o|mercanc[ií]a/i);
  });

  // --- #461: tallas del mismo color. La conversión conserva la combinación
  // exacta de cada línea (misma identidad que la reserva del pedido).
  it("#461 convierte un pedido con dos tallas del mismo color en entradas separadas sin fundirlas", async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      await setDoc(doc(fs, "products/p3"), {
        storeId: "pt-store", name: "Anillo Sol", sku: "AN", category: "jewelry", isPublic: true,
        variants: [{
          id: "v-dorado", color: "Dorado",
          sizes: [
            { id: "s6", size: "6", sku: "AN-D-6", quantityOnHand: 4, cost: 250, createdAt: NOW, updatedAt: NOW },
            { id: "s5", size: "5", sku: "AN-D-5", quantityOnHand: 4, cost: 250, createdAt: NOW, updatedAt: NOW },
          ],
          createdAt: NOW, updatedAt: NOW,
        }],
        createdAt: NOW, updatedAt: NOW,
      });
      await setDoc(doc(fs, "points/pt-store__vitridor"), {
        id: "pt-store__vitridor", storeId: "pt-store", name: "Vitrina plaza", active: true,
        createdAt: NOW, updatedAt: NOW,
      });
      await setDoc(doc(fs, "orders/order-tallas"), orderDoc("order-tallas", {
        items: [
          { productName: "Anillo Sol", productId: "p3", variantId: "v-dorado", variantColor: "Dorado", variantSizeId: "s6", variantSize: "6", variantSizeSku: "AN-D-6", quantity: 2, unitPrice: 500, subtotal: 1000, cost: 250, lineId: "order-tallas_L0" },
          { productName: "Anillo Sol", productId: "p3", variantId: "v-dorado", variantColor: "Dorado", variantSizeId: "s5", variantSize: "5", variantSizeSku: "AN-D-5", quantity: 1, unitPrice: 500, subtotal: 500, cost: 250, lineId: "order-tallas_L1" },
        ],
      }));
    });
    const res = await convert(operator.app, {
      storeId: "pt-store", pointId: "pt-store__vitridor", orderId: "order-tallas",
      physicalDate: "2026-11-21", intentId: "int-tallas",
    });
    expect(res.data).toMatchObject({ converted: true, entryCount: 2, units: 3 });
    const t6 = (await getDoc(doc(holder.db, "pointEntries/pe_int-tallas_0"))).data()!;
    expect(t6).toMatchObject({
      productId: "p3", variantId: "v-dorado", variantColor: "Dorado",
      variantSizeId: "s6", variantSize: "6", variantSizeSku: "AN-D-6",
      quantity: 2, markedPriceCents: 50000, unitCostCents: 25000, originOrderId: "order-tallas",
    });
    const t5 = (await getDoc(doc(holder.db, "pointEntries/pe_int-tallas_1"))).data()!;
    expect(t5).toMatchObject({ variantSizeId: "s5", variantSize: "5", quantity: 1 });
    // El almacén no vuelve a descontar: los estantes por talla quedan intactos.
    const p3 = (await getDoc(doc(holder.db, "products/p3"))).data()!;
    expect(p3.variants[0].sizes.find((s: { id: string }) => s.id === "s6").quantityOnHand).toBe(4);
    expect(p3.variants[0].sizes.find((s: { id: string }) => s.id === "s5").quantityOnHand).toBe(4);
  });

  it("#461 una talla que ya no existe detiene la conversión explicando, sin escribir nada", async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      await setDoc(doc(fs, "points/pt-store__vitridor2"), {
        id: "pt-store__vitridor2", storeId: "pt-store", name: "Vitrina plaza 2", active: true,
        createdAt: NOW, updatedAt: NOW,
      });
      await setDoc(doc(fs, "orders/order-fantasma"), orderDoc("order-fantasma", {
        items: [
          { productName: "Anillo Sol", productId: "p3", variantId: "v-dorado", variantColor: "Dorado", variantSizeId: "s-fantasma", variantSize: "9", variantSizeSku: "AN-D-9", quantity: 1, unitPrice: 500, subtotal: 500, cost: 250, lineId: "order-fantasma_L0" },
        ],
      }));
    });
    await expect(convert(operator.app, {
      storeId: "pt-store", pointId: "pt-store__vitridor2", orderId: "order-fantasma",
      physicalDate: "2026-11-21", intentId: "int-fantasma",
    })).rejects.toThrow(/talla 9/i);
    const order = (await getDoc(doc(holder.db, "orders/order-fantasma"))).data()!;
    expect(order.convertedToPointId).toBeUndefined();
    expect((await getDoc(doc(holder.db, "pointOperations/conv_int-fantasma"))).exists()).toBe(false);
    expect((await getDoc(doc(holder.db, "pointEntries/pe_int-fantasma_0"))).exists()).toBe(false);
  });

  // Dictamen de código (25-nov): a malformed line (talla sin color) must fail
  // closed server-side too — the client preview skips it, so accepting it
  // would diverge entryCount/units from what the operator approved.
  it("#461 una línea con talla sin color detiene la conversión (paridad con la vista previa)", async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      await setDoc(doc(fs, "points/pt-store__vitridor3"), {
        id: "pt-store__vitridor3", storeId: "pt-store", name: "Vitrina plaza 3", active: true,
        createdAt: NOW, updatedAt: NOW,
      });
      await setDoc(doc(fs, "orders/order-huerfana"), orderDoc("order-huerfana", {
        items: [
          { productName: "Perfume Chanel Chance 100 ml", productId: "p1", variantSizeId: "s6", variantSize: "6", quantity: 1, unitPrice: 950, subtotal: 950, cost: 400, lineId: "order-huerfana_L0" },
        ],
      }));
    });
    await expect(convert(operator.app, {
      storeId: "pt-store", pointId: "pt-store__vitridor3", orderId: "order-huerfana",
      physicalDate: "2026-11-21", intentId: "int-huerfana",
    })).rejects.toThrow(/talla sin un color/i);
    expect((await getDoc(doc(holder.db, "pointOperations/conv_int-huerfana"))).exists()).toBe(false);
  });

  // ── #568 (contrato 28-nov): la regresión OBLIGATORIA — el recorrido real
  // desde Pedidos, sin sembrar el estado a mano. La última pieza se registra
  // con el escritor de producción (registerDeliveryTx), el pedido pasa a
  // «Entregado» en la misma operación, y SOLO con la confirmación explícita
  // de Fer el pedido se convierte en el surtido inicial del punto. ──────────
  it("#568 contrato: registra la última pieza desde Pedidos (→ «Entregado») y la conversión exige la confirmación de Fer", async () => {
    const before = {
      p1: (await getDoc(doc(holder.db, "products/p1"))).data()!.quantityOnHand,
      cafe: (await getDoc(doc(holder.db, "products/p2"))).data()!.variants[0].quantityOnHand,
    };

    // 1) El flujo normal de Pedidos: Fer registra la entrega de TODAS las
    //    piezas (con el saldo pendiente confirmado, como en la hoja real).
    const updated = await registerDeliveryTx({
      orderId: "order-flujo",
      storeId: "pt-store",
      delivery: {
        id: "dev-flujo",
        orderId: "order-flujo",
        storeId: "pt-store",
        deliveredAt: "2026-11-20",
        recordedAt: NOW,
        by: operator.uid,
        lines: [
          { productId: "p1", quantity: 2 },
          { productId: "p2", variantId: "v-cafe", quantity: 3 },
        ],
      },
      confirmDeliveredWithBalance: true,
    });
    expect(updated.orderStatus).toBe("delivered");
    expect(updated.deliveries).toHaveLength(1);

    // 2) Sin la confirmación explícita, el guardado rechaza y NO queda rastro.
    await expect(
      convert(operator.app, {
        storeId: "pt-store", pointId: "pt-store__fluja", orderId: "order-flujo",
        physicalDate: "2026-11-21", intentId: "int-flujo-sin-confirmar",
      })
    ).rejects.toThrow(/Confirma que todas las piezas quedaron en este punto/);
    const untouched = (await getDoc(doc(holder.db, "orders/order-flujo"))).data()!;
    expect(untouched.convertedToPointId).toBeUndefined();
    expect(
      (await getDoc(doc(holder.db, "pointOperations/conv_int-flujo-sin-confirmar"))).exists()
    ).toBe(false);

    // 3) Con la confirmación: convierte — historial intacto, almacén sin
    //    cambios, cada pieza contada una sola vez.
    const res = await convert(operator.app, {
      storeId: "pt-store", pointId: "pt-store__fluja", orderId: "order-flujo",
      physicalDate: "2026-11-21", intentId: "int-flujo", piecesStayedAtPoint: true,
    });
    expect(res.data).toMatchObject({ converted: true, entryCount: 2, units: 5 });
    const order = (await getDoc(doc(holder.db, "orders/order-flujo"))).data()!;
    expect(order.convertedToPointId).toBe("pt-store__fluja");
    expect(order.orderStatus).toBe("delivered");
    expect(order.deliveries).toHaveLength(1);
    expect(order.deliveries[0].lines).toEqual([
      { productId: "p1", quantity: 2 },
      { productId: "p2", variantId: "v-cafe", quantity: 3 },
    ]);
    expect((await getDoc(doc(holder.db, "pointEntries/pe_int-flujo_0"))).data()!).toMatchObject({
      productId: "p1", quantity: 2, originOrderId: "order-flujo",
    });
    expect((await getDoc(doc(holder.db, "products/p1"))).data()!.quantityOnHand).toBe(before.p1);
    expect((await getDoc(doc(holder.db, "products/p2"))).data()!.variants[0].quantityOnHand).toBe(before.cafe);

    // 4) Un reintento no duplica entradas (idempotencia por intento).
    const retry = await convert(operator.app, {
      storeId: "pt-store", pointId: "pt-store__fluja", orderId: "order-flujo",
      physicalDate: "2026-11-21", intentId: "int-flujo", piecesStayedAtPoint: true,
    });
    expect(retry.data).toMatchObject({ converted: false, alreadyConverted: true });
    expect((await getDoc(doc(holder.db, "pointEntries/pe_int-flujo_0"))).data()!.quantity).toBe(2);
  });
});

// #568 r2 (hallazgos Testing adversarial, 2-dic): «Entregado» SIN registro
// de entregas también exige la confirmación de Fer (el estado vacío no
// prueba destino), y la repetición de un intento comprueba tienda, punto y
// pedido antes de bendecir «ya convertido».
async function convertR2(app: import("firebase/app").FirebaseApp, data: Record<string, unknown>) {
  const { getFunctions, httpsCallable, connectFunctionsEmulator } = await import("firebase/functions");
  const fns = getFunctions(app, "us-east1");
  const [fnHost, fnPort] = (process.env.FUNCTIONS_EMULATOR_HOST ?? "127.0.0.1:5001").split(":");
  connectFunctionsEmulator(fns, fnHost, Number(fnPort));
  return httpsCallable(fns, "convertOrderToFirstSurtido")(data);
}

describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)("#568 r2 — confirmación e idempotencia con identidad (callables)", () => {
  let r2env: RulesTestEnvironment;
  let op: { app: import("firebase/app").FirebaseApp; uid: string };
  let opA: { app: import("firebase/app").FirebaseApp; uid: string };
  let opB: { app: import("firebase/app").FirebaseApp; uid: string };
  beforeAll(async () => {
    r2env = await initializeTestEnvironment({
      projectId: "store-os-dev",
      firestore: { rules: readFileSync("firestore.rules", "utf8") },
    });
    op = await emulatedClientApp(`r2-op-${Date.now()}`);
    opA = await emulatedClientApp(`r2b-a-${Date.now()}`);
    opB = await emulatedClientApp(`r2b-b-${Date.now()}`);
    await r2env.clearFirestore();
    await r2env.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      await setDoc(doc(fs, "users/tx-user2"), { role: "member" });
      await setDoc(doc(fs, "adminStores/r2-store"), { ownerUid: "tx-user2", memberUids: ["tx-user2", op.uid] });
      await setDoc(doc(fs, "products/r2p"), { storeId: "r2-store", name: "Collar r2", category: "jewelry", quantityOnHand: 2, isPublic: true, createdAt: NOW, updatedAt: NOW });
      await setDoc(doc(fs, "points/r2-store__pto"), { id: "r2-store__pto", storeId: "r2-store", name: "Punto r2", active: true, createdAt: NOW, updatedAt: NOW });
      await setDoc(doc(fs, "orders/r2-order"), {
        id: "r2-order", storeId: "r2-store", customerId: "c1", deposit: 0,
        orderStatus: "delivered", paymentStatus: "unpaid",
        items: [{ lineId: "l1", productId: "r2p", productName: "Collar r2", quantity: 2, unitPrice: 100, subtotal: 200 }],
        createdAt: NOW, updatedAt: NOW,
      });
      await setDoc(doc(fs, "users/ua"), { role: "member" });
      await setDoc(doc(fs, "users/ub"), { role: "member" });
      await setDoc(doc(fs, "adminStores/storeA"), { ownerUid: "ua", memberUids: ["ua", opA.uid] });
      await setDoc(doc(fs, "adminStores/storeB"), { ownerUid: "ub", memberUids: ["ub", opB.uid] });
      for (const storeId of ["storeA", "storeB"]) {
        await setDoc(doc(fs, `products/${storeId}_p`), { storeId, name: `Pieza ${storeId}`, category: "jewelry", quantityOnHand: 1, isPublic: true, createdAt: NOW, updatedAt: NOW });
        await setDoc(doc(fs, `points/${storeId}__pto`), { id: `${storeId}__pto`, storeId, name: `Punto ${storeId}`, active: true, createdAt: NOW, updatedAt: NOW });
        await setDoc(doc(fs, `orders/${storeId}_order`), {
          id: `${storeId}_order`, storeId, customerId: "c1", deposit: 0,
          orderStatus: "confirmed", paymentStatus: "unpaid",
          items: [{ lineId: "l1", productId: `${storeId}_p`, productName: `Pieza ${storeId}`, quantity: 1, unitPrice: 100, subtotal: 100 }],
          createdAt: NOW, updatedAt: NOW,
        });
      }
      await setDoc(doc(fs, "products/storeA_payload_p"), { storeId: "storeA", name: "Pieza payload", category: "jewelry", quantityOnHand: 1, isPublic: true, createdAt: NOW, updatedAt: NOW });
      await setDoc(doc(fs, "points/storeA_payload_pt"), { id: "storeA_payload_pt", storeId: "storeA", name: "Punto payload", active: true, createdAt: NOW, updatedAt: NOW });
      await setDoc(doc(fs, "orders/storeA_payload_order"), {
        id: "storeA_payload_order", storeId: "storeA", customerId: "c1", deposit: 0,
        orderStatus: "confirmed", paymentStatus: "unpaid",
        items: [{ lineId: "l1", productId: "storeA_payload_p", productName: "Pieza payload", quantity: 1, unitPrice: 100, subtotal: 100 }],
        createdAt: NOW, updatedAt: NOW,
      });
      await setDoc(doc(fs, "orders/storeA_otro"), {
        id: "storeA_otro", storeId: "storeA", customerId: "c1", deposit: 0,
        orderStatus: "confirmed", paymentStatus: "unpaid",
        items: [{ lineId: "l1", productId: "storeA_p", productName: "Pieza A", quantity: 1, unitPrice: 100, subtotal: 100 }],
        createdAt: NOW, updatedAt: NOW,
      });
      await setDoc(doc(fs, "adminStores/r2-close-store"), { ownerUid: "tx-user2", memberUids: ["tx-user2", op.uid] });
      await setDoc(doc(fs, "products/r2-close-p"), { storeId: "r2-close-store", name: "Collar cierre", category: "jewelry", quantityOnHand: 2, isPublic: true, createdAt: NOW, updatedAt: NOW });
      await setDoc(doc(fs, "closes/r2-close-store__2026-10"), {
        id: "r2-close-store__2026-10", storeId: "r2-close-store", period: "2026-10",
        authorizedByUid: "tx-user2", authorizedAt: NOW, version: 1,
      });
      await setDoc(doc(fs, "orders/r2-legacy-closed"), {
        id: "r2-legacy-closed", storeId: "r2-close-store", customerId: "c1", deposit: 0,
        orderStatus: "delivered", paymentStatus: "unpaid",
        items: [{ lineId: "l1", productId: "r2-close-p", productName: "Collar cierre", quantity: 1, unitPrice: 100, subtotal: 100 }],
        createdAt: NOW, updatedAt: NOW,
      });
      await setDoc(doc(fs, "points/r2-store__legacy-closed"), {
        id: "r2-store__legacy-closed", storeId: "r2-close-store", name: "Punto legado", active: true,
        createdAt: NOW, updatedAt: NOW,
      });
      await setDoc(doc(fs, "orders/r2-utc-month"), {
        id: "r2-utc-month", storeId: "r2-close-store", customerId: "c1", deposit: 0,
        orderStatus: "delivered", paymentStatus: "unpaid",
        items: [{ lineId: "l1", productId: "r2-close-p", productName: "Collar cierre", quantity: 1, unitPrice: 100, subtotal: 100 }],
        deliveries: [{ id: "d-utc", orderId: "r2-utc-month", storeId: "r2-close-store", deliveredAt: "2026-11-01T03:00:00.000Z", recordedAt: NOW, by: "u1", lines: [{ productId: "r2-close-p", quantity: 1 }] }],
        createdAt: NOW, updatedAt: NOW,
      });
      await setDoc(doc(fs, "points/r2-store__utc-month"), {
        id: "r2-store__utc-month", storeId: "r2-close-store", name: "Punto UTC", active: true,
        createdAt: NOW, updatedAt: NOW,
      });
      await setDoc(doc(fs, "orders/r2-revision"), {
        id: "r2-revision", storeId: "r2-store", customerId: "c1", deposit: 0,
        orderStatus: "confirmed", paymentStatus: "unpaid",
        items: [{ lineId: "l1", productId: "r2p", productName: "Collar r2", quantity: 1, unitPrice: 100, subtotal: 100 }],
        createdAt: NOW, updatedAt: NOW,
      });
      await setDoc(doc(fs, "points/r2-store__revision"), {
        id: "r2-store__revision", storeId: "r2-store", name: "Punto revisión", active: true,
        createdAt: NOW, updatedAt: NOW,
      });
    });
  });
  afterAll(async () => { await r2env?.cleanup(); });

  it("«Entregado» SIN entregas NO convierte sin la confirmación explícita (repro QA)", async () => {
    // Fixtures sembrados en beforeAll: r2-order está «Entregado» SIN entregas.
    const readOrder = async () => (await getDoc(doc(getFirestore(op.app), "orders/r2-order"))).data();
    expect(await readOrder()).toBeDefined();
    await expect(
        convertR2(op.app, { storeId: "r2-store", pointId: "r2-store__pto", orderId: "r2-order", physicalDate: "2026-12-01", intentId: "r2-sin-confirmar" })
      ).rejects.toThrow(/Confirma que todas las piezas quedaron en este punto/);
      const order = await readOrder();
      expect(order).toBeDefined();
      expect(order!.convertedToPointId).toBeUndefined();
      // Con la confirmación explícita, convierte.
      const res = await convertR2(op.app, { storeId: "r2-store", pointId: "r2-store__pto", orderId: "r2-order", physicalDate: "2026-12-01", intentId: "r2-confirmado", piecesStayedAtPoint: true });
      expect(res.data).toMatchObject({ converted: true, units: 2 });
  });

  it("la repetición de un intento comprueba tienda, punto y pedido — nunca bendice datos ajenos", async () => {
      const first = await convertR2(opA.app, { storeId: "storeA", pointId: "storeA__pto", orderId: "storeA_order", physicalDate: "2026-12-01", intentId: "r2-shared" });
      expect(first.data).toMatchObject({ converted: true, units: 1 });
      // Mismo intentId desde la tienda B (pedido y punto propios): rechazo.
      await expect(
        convertR2(opB.app, { storeId: "storeB", pointId: "storeB__pto", orderId: "storeB_order", physicalDate: "2026-12-01", intentId: "r2-shared" })
      ).rejects.toMatchObject({ code: "functions/already-exists" });
      // Mismo intentId, misma tienda pero OTRO pedido: también rechazo
      // (sembrado en beforeAll).
      await expect(
        convertR2(opA.app, { storeId: "storeA", pointId: "storeA__pto", orderId: "storeA_otro", physicalDate: "2026-12-01", intentId: "r2-shared" })
      ).rejects.toMatchObject({ code: "functions/already-exists" });
  });

  it("un reintento con distinta fecha o confirmación no acepta un payload diferente", async () => {
    const data = { storeId: "storeA", pointId: "storeA_payload_pt", orderId: "storeA_payload_order", physicalDate: "2026-12-01", intentId: "r2-payload" };
    await convertR2(opA.app, data);
    await expect(convertR2(opA.app, { ...data, physicalDate: "2026-12-02" })).rejects.toMatchObject({ code: "functions/already-exists" });
    await expect(convertR2(opA.app, { ...data, piecesStayedAtPoint: true })).rejects.toMatchObject({ code: "functions/already-exists" });
  });

  it("mantiene idempotentes los movimientos legados sin campo de confirmación", async () => {
    await r2env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "pointOperations/conv_r2-legacy-intent"), {
        id: "conv_r2-legacy-intent", storeId: "r2-store", pointId: "r2-store__pto",
        kind: "first_surtido", intentionId: "r2-legacy-intent", orderId: "r2-order",
        physicalDate: "2026-12-01", entryCount: 1, units: 2,
      });
    });
    const retry = await convertR2(op.app, {
      storeId: "r2-store", pointId: "r2-store__pto", orderId: "r2-order",
      physicalDate: "2026-12-01", intentId: "r2-legacy-intent", piecesStayedAtPoint: true,
    });
    expect(retry.data).toMatchObject({ converted: false, alreadyConverted: true, pointId: "r2-store__pto" });
  });

  it("bloquea fechas de cierre desconocidas y convierte fechas en el mes CDMX, registrando su revisión", async () => {
    await expect(convertR2(op.app, {
      storeId: "r2-close-store", pointId: "r2-store__legacy-closed", orderId: "r2-legacy-closed",
      physicalDate: "2026-12-01", intentId: "r2-legacy-closed", piecesStayedAtPoint: true,
    })).rejects.toThrow(/fecha de entrega.*no se puede comprobar/i);
    expect((await getDoc(doc(getFirestore(op.app), "orders/r2-legacy-closed"))).data()?.convertedToPointId).toBeUndefined();

    await expect(convertR2(op.app, {
      storeId: "r2-close-store", pointId: "r2-store__utc-month", orderId: "r2-utc-month",
      physicalDate: "2026-11-02", intentId: "r2-utc-month", piecesStayedAtPoint: true,
    })).rejects.toThrow(/mes ya está cerrado/i);

    const successful = await convertR2(op.app, {
      storeId: "r2-store", pointId: "r2-store__revision", orderId: "r2-revision",
      physicalDate: "2026-11-21", intentId: "r2-revision",
    });
    expect(successful.data).toMatchObject({ converted: true });
    expect((await getDoc(doc(getFirestore(op.app), "adminStores/r2-store/pointCloseRevisions/2026-11"))).data()?.revision).toBe(1);
  });
});
