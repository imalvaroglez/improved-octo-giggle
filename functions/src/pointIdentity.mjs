// Point names are coordinated only on administrative identity changes.
import { onCall, HttpsError } from "firebase-functions/v2/https";
import { getFirestore, FieldValue } from "firebase-admin/firestore";

const PLATFORM_ADMIN_EMAILS = new Set(["admin@store.os", "imalvaroglez@gmail.com"]);

function isDocumentId(id) {
  return typeof id === "string" && id.length > 0 && id !== "." && id !== ".." && !id.includes("/");
}

function comparableName(name) {
  return name.trim().normalize("NFC").toLocaleLowerCase("es-MX");
}

export const savePointIdentity = onCall(
  { region: "us-east1", maxInstances: 3, retry: false, memory: "256MiB", timeoutSeconds: 30, minInstances: 0 },
  async (req) => {
    if (!req.auth) throw new HttpsError("unauthenticated", "Inicia sesión.");

    const { action, storeId, pointId, expectedName, priceTierId } = req.data ?? {};
    const name = typeof req.data?.name === "string" ? req.data.name.trim() : "";
    if (!isDocumentId(storeId) || !isDocumentId(pointId) || !name) {
      throw new HttpsError("invalid-argument", "Revisa la tienda, el punto y el nombre.");
    }
    if (action !== "create" && action !== "rename") {
      throw new HttpsError("invalid-argument", "Indica si vas a crear o renombrar el punto.");
    }
    if (action === "create" && (!pointId.startsWith(`${storeId}__`) ||
      (priceTierId !== undefined && typeof priceTierId !== "string"))) {
      throw new HttpsError("invalid-argument", "Revisa los datos del punto nuevo.");
    }
    if (action === "rename" && typeof expectedName !== "string") {
      throw new HttpsError("invalid-argument", "Abre el punto para comprobar su nombre actual.");
    }

    const db = getFirestore();
    const store = db.collection("adminStores").doc(storeId);
    const lock = store.collection("pointIdentity").doc("revision");
    const points = db.collection("points");
    const point = points.doc(pointId);
    const key = comparableName(name);
    const email = String(req.auth.token.email ?? "").toLowerCase();

    return db.runTransaction(async (tx) => {
      const membership = await tx.get(store);
      if (!membership.exists || (!PLATFORM_ADMIN_EMAILS.has(email) &&
        membership.get("ownerUid") !== req.auth.uid &&
        !(membership.get("memberUids") ?? []).includes(req.auth.uid))) {
        throw new HttpsError("permission-denied", "No tienes acceso a esta tienda.");
      }

      // Both writers read and advance the same revision. This also orders an
      // insertion racing another transaction whose name query was still empty.
      await tx.get(lock);
      const snapshot = await tx.get(point);
      const current = snapshot.data();
      if (current && current.storeId !== storeId) {
        throw new HttpsError("not-found", "No se encontró el punto de esta tienda.");
      }

      if (action === "create" && current) {
        if (typeof current.name !== "string" || comparableName(current.name) !== key) {
          throw new HttpsError("failed-precondition", "No se pudo recuperar este intento de alta.");
        }
        return { ...current, id: point.id };
      }
      if (action === "rename") {
        if (!current?.active) throw new HttpsError("not-found", "No se encontró el punto activo de esta tienda.");
        if (current.name === name) return { ...current, id: point.id };
        if (current.name !== expectedName) return null;
      }

      // Project only names, including older points without auxiliary fields.
      const active = await tx.get(points.where("storeId", "==", storeId).where("active", "==", true).select("name"));
      const taken = active.docs.some((candidate) => {
        const otherName = candidate.get("name");
        return candidate.id !== point.id && typeof otherName === "string" && comparableName(otherName) === key;
      });
      if (taken) throw new HttpsError("already-exists", "Ya existe un punto activo con ese nombre.");

      const updatedAt = new Date().toISOString();
      if (current) {
        tx.update(point, { name, updatedAt });
      } else {
        tx.create(point, {
          name, storeId, active: true, commissionRate: 0.2, createdAt: updatedAt, updatedAt,
          ...(priceTierId ? { priceTierId } : {}),
        });
      }
      tx.set(lock, { revision: FieldValue.increment(1) }, { merge: true });
      return {
        ...(current ?? {
          storeId, active: true, commissionRate: 0.2, createdAt: updatedAt,
          ...(priceTierId ? { priceTierId } : {}),
        }),
        id: point.id, name, updatedAt,
      };
    });
  },
);
