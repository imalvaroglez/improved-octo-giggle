// Durable recovery for a point operation whose callable response was lost.
// The client can only save/load/clear through these authenticated callables;
// point stock and audit evidence remain writable only by their own callables.
import { onCall, HttpsError } from "firebase-functions/v2/https";
import { getFirestore, FieldValue } from "firebase-admin/firestore";

const PLATFORM_ADMIN_EMAILS = new Set(["admin@store.os", "imalvaroglez@gmail.com"]);

function requireAuth(req) {
  if (!req.auth?.uid) throw new HttpsError("unauthenticated", "Inicia sesión.");
}

function intentDocId(uid, pointId, kind) {
  return `intent_${uid}_${pointId}_${kind}`;
}

export async function markPointOperationIntentRefused({ uid, storeId, pointId, kind, intentId }) {
  if (!uid || !storeId || !pointId || !intentId) return;
  const db = getFirestore();
  const ref = db.collection("pointOperationIntents").doc(intentDocId(uid, pointId, kind));
  await db.runTransaction(async (tx) => {
    const saved = await tx.get(ref);
    if (saved.exists && saved.get("ownerUid") === uid && saved.get("storeId") === storeId && saved.get("intentId") === intentId) {
      tx.update(ref, { status: "refused", updatedAt: FieldValue.serverTimestamp() });
    }
  });
}

async function requireOperator(tx, db, storeId, auth) {
  const email = String(auth?.token?.email ?? "").toLowerCase();
  if (PLATFORM_ADMIN_EMAILS.has(email) && auth?.token?.email_verified === true) return;
  const membership = await tx.get(db.collection("adminStores").doc(storeId));
  if (!(membership.get("memberUids") ?? []).includes(auth.uid) && membership.get("ownerUid") !== auth.uid) {
    throw new HttpsError("permission-denied", "No tienes acceso a esta tienda.");
  }
}

function validateRequest(data) {
  const { storeId, pointId, kind, action } = data ?? {};
  if (![storeId, pointId].every((value) => typeof value === "string" && value && value.length <= 128 && !value.includes("/"))) {
    throw new HttpsError("invalid-argument", "Falta la tienda o el punto.");
  }
  if (kind !== "cut" && kind !== "withdraw") throw new HttpsError("invalid-argument", "Tipo de operación inválido.");
  if (!["save", "load", "clear"].includes(action)) throw new HttpsError("invalid-argument", "Acción de recuperación inválida.");
  return { storeId, pointId, kind, action };
}

export const managePointOperationIntent = onCall(
  { region: "us-east1", maxInstances: 3, retry: false, memory: "256MiB", timeoutSeconds: 30, minInstances: 0 },
  async (req) => {
    requireAuth(req);
    const { storeId, pointId, kind, action } = validateRequest(req.data);
    const db = getFirestore();
    const uid = req.auth.uid;
    const ref = db.collection("pointOperationIntents").doc(intentDocId(uid, pointId, kind));

    if (action === "load") {
      const record = await db.runTransaction(async (tx) => {
        await requireOperator(tx, db, storeId, req.auth);
        const point = await tx.get(db.collection("points").doc(pointId));
        if (!point.exists || point.get("storeId") !== storeId) throw new HttpsError("not-found", "No se encontró el punto de venta de esta tienda.");
        const saved = await tx.get(ref);
        return saved.exists && saved.get("storeId") === storeId ? saved.data() : null;
      });
      return { intent: record };
    }

    if (action === "clear") {
      const intentId = req.data?.intentId;
      if (typeof intentId !== "string" || !intentId) throw new HttpsError("invalid-argument", "Falta la intención que se va a resolver.");
      let cleared = false;
      await db.runTransaction(async (tx) => {
        await requireOperator(tx, db, storeId, req.auth);
        const saved = await tx.get(ref);
        if (!saved.exists || saved.get("storeId") !== storeId || saved.get("intentId") !== intentId) return;
        const operationPrefix = kind === "cut" ? "corte_" : "reti_";
        const operation = await tx.get(db.collection("pointOperations").doc(`${operationPrefix}${intentId}`));
        const operationMatches = operation.exists && operation.get("storeId") === storeId && operation.get("pointId") === pointId;
        if (operationMatches || saved.get("status") === "refused") {
          tx.delete(ref);
          cleared = true;
        }
      });
      return { cleared };
    }

    const payload = req.data?.payload;
    if (!payload || typeof payload !== "object" || Array.isArray(payload) ||
      payload.storeId !== storeId || payload.pointId !== pointId ||
      typeof payload.intentId !== "string" || !payload.intentId) {
      throw new HttpsError("invalid-argument", "La captura que se va a guardar no corresponde con la tienda y el punto.");
    }
    if (kind === "cut" && (!Array.isArray(payload.lines) || !Array.isArray(payload.writeOffs) ||
      !Array.isArray(payload.expectedSaleAllocations) || !Array.isArray(payload.expectedWriteOffAllocations))) {
      throw new HttpsError("invalid-argument", "La captura del corte está incompleta.");
    }
    if (kind === "withdraw" && (!Array.isArray(payload.lines) || !Array.isArray(payload.expectedAllocations))) {
      throw new HttpsError("invalid-argument", "La captura del retiro está incompleta.");
    }
    const encoded = JSON.stringify(payload);
    if (encoded.length > 180_000) throw new HttpsError("invalid-argument", "La captura es demasiado grande para recuperarla de forma segura.");

    await db.runTransaction(async (tx) => {
      await requireOperator(tx, db, storeId, req.auth);
      const point = await tx.get(db.collection("points").doc(pointId));
      if (!point.exists || point.get("storeId") !== storeId) throw new HttpsError("not-found", "No se encontró el punto de venta de esta tienda.");
      const saved = await tx.get(ref);
      if (saved.exists && (saved.get("storeId") !== storeId || saved.get("intentId") !== payload.intentId)) {
        throw new HttpsError("failed-precondition", "Hay una operación anterior pendiente de comprobar. Revísala antes de iniciar otra.");
      }
      tx.set(ref, {
        storeId, pointId, ownerUid: uid, kind,
        intentId: payload.intentId,
        payload: JSON.parse(encoded),
        status: "pending",
        updatedAt: FieldValue.serverTimestamp(),
      });
    });
    return { saved: true };
  },
);
