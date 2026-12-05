import { onCall, HttpsError } from "firebase-functions/v2/https";
import { getFirestore } from "firebase-admin/firestore";
import {
  docReceivedCents,
  incidentsRefundCommittedCents,
  incidentsSaleAdjustmentCents,
  orderTotalCents,
} from "./creditMath.mjs";

const PLATFORM_ADMIN_EMAILS = new Set(["admin@store.os", "imalvaroglez@gmail.com"]);
const INCIDENT_RESOLUTIONS = new Set(["replacement_equivalent", "replacement_with_difference", "wait_restock", "refund"]);
const CALLABLE_OPTIONS = { region: "us-east1", maxInstances: 3, retry: false, memory: "256MiB", timeoutSeconds: 30, minInstances: 0 };

function isPlatformAdmin(auth) {
  const email = String(auth?.token?.email ?? "").trim().toLowerCase();
  return auth?.token?.email_verified === true && PLATFORM_ADMIN_EMAILS.has(email);
}

function cents(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function committedForIncident(incident) {
  if ((incident.events ?? []).some((event) => event?.kind === "closed_no_change")) return 0;
  const resolution = incident.resolution;
  if (!resolution) return 0;
  if (Number.isSafeInteger(resolution.refundOwedCents)) return Math.max(0, resolution.refundOwedCents);
  if (resolution.kind !== "refund") return 0;
  const unit = cents(resolution.refundUnitPriceCents);
  const quantity = typeof incident.quantity === "number" && Number.isFinite(incident.quantity)
    ? Math.max(1, Math.round(incident.quantity)) : 1;
  return unit * quantity;
}

function commitmentsFor(order, incidents) {
  const saved = order.incidentRefundCommitments;
  if (saved && typeof saved === "object" && !Array.isArray(saved)) return { ...saved };
  return Object.fromEntries(incidents.map((incident) => [incident.id, committedForIncident(incident)]));
}

function scalarCommitment(order, commitments) {
  if (Object.hasOwn(order, "incidentRefundCommittedCents")) {
    const value = order.incidentRefundCommittedCents;
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new HttpsError("failed-precondition", "El compromiso de devolución por incidencias no tiene una precisión válida.");
    }
    return value;
  }
  return Object.values(commitments).reduce((sum, value) => sum + cents(value), 0);
}

function reconciledRefundCents(order, incidents, incident, resolution, replacement) {
  const quantity = Math.max(1, Math.round(incident.quantity || 1));
  const pieceCents = cents(incident.originalUnitPriceCents) * quantity;
  const storedResolution = { ...resolution, saleAdjustmentUnitCents: incident.originalUnitPriceCents };
  const proposedIncident = { ...incident, resolution: storedResolution, ...(replacement ? { replacement } : {}) };
  const others = incidents.filter((saved) => saved.id !== incident.id);
  const saleAdjustment = incidentsSaleAdjustmentCents([...others, proposedIncident]) - incidentsSaleAdjustmentCents(others);
  const effectiveTotalAfter = Math.max(0, orderTotalCents(order) + incidentsSaleAdjustmentCents(others) + saleAdjustment);
  const creditApplied = cents(order.creditAppliedCents);
  const creditConsumed = cents(order.creditConsumedCents);
  const covered = docReceivedCents(order) + creditApplied;
  const otherRefunds = incidentsRefundCommittedCents(others);
  const available = covered - effectiveTotalAfter - creditConsumed - otherRefunds;
  const cap = resolution.kind === "refund"
    ? pieceCents
    : resolution.kind === "replacement_with_difference" ? Math.max(0, -saleAdjustment) : 0;
  const reconciled = Math.max(0, Math.min(cap, available));
  const cash = reconciled - Math.min(creditApplied, reconciled);
  return resolution.destination === "refund_pending" ? cash : 0;
}

function validateEvent(event) {
  if (!event || typeof event.id !== "string" || !event.id || event.id.includes("/")) {
    throw new HttpsError("invalid-argument", "El evento de incidencia no es válido.");
  }
  if (event.kind !== "resolution_agreed" && event.kind !== "closed_no_change") {
    throw new HttpsError("invalid-argument", "Este evento no modifica un compromiso de devolución.");
  }
  if (typeof event.at !== "string" || !Number.isFinite(Date.parse(event.at))) {
    throw new HttpsError("invalid-argument", "La fecha del evento no es válida.");
  }
}

/**
 * The Admin transaction owns the financial incident transitions. Client SDK
 * writes can still append ordinary history, but cannot create or release the
 * reserve used by refundCancelledOrder.
 */
export const applyOrderIncidentFinancialEvent = onCall(
  CALLABLE_OPTIONS,
  async (req) => {
    if (!req.auth?.uid) throw new HttpsError("unauthenticated", "Inicia sesión.");
    const { storeId, orderId, incidentId } = req.data ?? {};
    const event = req.data?.event;
    if (typeof storeId !== "string" || !storeId || typeof orderId !== "string" || !orderId
      || typeof incidentId !== "string" || !incidentId || incidentId.includes("/")) {
      throw new HttpsError("invalid-argument", "Faltan los datos del pedido o de la incidencia.");
    }
    validateEvent(event);

    const db = getFirestore();
    const orderRef = db.collection("orders").doc(orderId);
    const storeRef = db.collection("adminStores").doc(storeId);
    return db.runTransaction(async (tx) => {
      const [orderSnap, storeSnap] = await Promise.all([tx.get(orderRef), tx.get(storeRef)]);
      if (!orderSnap.exists) throw new HttpsError("not-found", "No se encontró el pedido.");
      const order = orderSnap.data();
      if (order.storeId !== storeId) throw new HttpsError("permission-denied", "El pedido pertenece a otra tienda.");
      if (!isPlatformAdmin(req.auth) && storeSnap.get("ownerUid") !== req.auth.uid
        && !(storeSnap.get("memberUids") ?? []).includes(req.auth.uid)) {
        throw new HttpsError("permission-denied", "No tienes acceso a esta tienda.");
      }

      const incidents = Array.isArray(order.incidents) ? order.incidents : [];
      const index = incidents.findIndex((incident) => incident.id === incidentId);
      if (index < 0) throw new HttpsError("not-found", "No se encontró la incidencia.");
      if (incidents.some((incident) => (incident.events ?? []).some((saved) => saved.id === event.id))) {
        return { changed: false };
      }
      const incident = incidents[index];
      if ((incident.events ?? []).some((saved) => saved.kind === "closed_no_change")) {
        throw new HttpsError("failed-precondition", "La incidencia ya está cerrada sin cambio y no admite más acciones.");
      }

      const nextIncidents = [...incidents];
      const commitments = commitmentsFor(order, incidents);
      let totalCommitted = scalarCommitment(order, commitments);
      if (event.kind === "resolution_agreed") {
        if ((incident.resolution) || !(incident.events ?? []).some((saved) => saved.kind === "opened")) {
          throw new HttpsError("failed-precondition", "Esta incidencia ya tiene una resolución acordada o no se ha abierto.");
        }
        const resolution = req.data?.resolution;
        const replacement = req.data?.replacement;
        if (!resolution || !INCIDENT_RESOLUTIONS.has(resolution.kind)) {
          throw new HttpsError("invalid-argument", "Elige una resolución válida para la incidencia.");
        }
        if ((resolution.kind === "replacement_equivalent" || resolution.kind === "replacement_with_difference")
          && (!replacement || typeof replacement.productId !== "string" || !replacement.productId)) {
          throw new HttpsError("failed-precondition", "Elige la pieza que entregas como reemplazo.");
        }
        const needsDestination = resolution.kind === "refund"
          || (resolution.kind === "replacement_with_difference" && replacement?.chargeDifference
            && replacement.unitPriceCents < incident.originalUnitPriceCents);
        if (needsDestination && resolution.destination !== "refund_pending" && resolution.destination !== "credit_accepted") {
          throw new HttpsError("failed-precondition", "Elige con la clienta el destino del importe: reembolso pendiente o crédito para sus pedidos.");
        }
        const savedResolution = { ...resolution, saleAdjustmentUnitCents: incident.originalUnitPriceCents };
        if (needsDestination) {
          savedResolution.refundOwedCents = reconciledRefundCents(order, incidents, incident, savedResolution, replacement);
        }
        const oldCommitted = cents(commitments[incidentId]);
        const newCommitted = cents(savedResolution.refundOwedCents);
        totalCommitted = totalCommitted - oldCommitted + newCommitted;
        if (!Number.isSafeInteger(totalCommitted) || totalCommitted < 0) {
          throw new HttpsError("failed-precondition", "El compromiso de devolución excede la precisión admitida.");
        }
        commitments[incidentId] = newCommitted;
        nextIncidents[index] = {
          ...incident,
          resolution: savedResolution,
          ...(replacement ? { replacement } : {}),
          events: [...(incident.events ?? []), { ...event, by: req.auth.uid }],
        };
      } else {
        if ((incident.events ?? []).some((saved) => saved.kind === "confirmed")) {
          throw new HttpsError("failed-precondition", "Esta incidencia ya tiene hechos ejecutados (recepción de la pieza, reemplazo o reembolso). No se puede cerrar sin cambio.");
        }
        if (typeof event.detail?.reason !== "string" || !event.detail.reason.trim()) {
          throw new HttpsError("invalid-argument", "Escribe el motivo del cierre: la clienta desistió del cambio antes de que ocurriera algo.");
        }
        totalCommitted -= cents(commitments[incidentId]);
        if (!Number.isSafeInteger(totalCommitted) || totalCommitted < 0) {
          throw new HttpsError("failed-precondition", "El compromiso de devolución no permite cerrar la incidencia.");
        }
        commitments[incidentId] = 0;
        nextIncidents[index] = { ...incident, events: [...(incident.events ?? []), { ...event, by: req.auth.uid }] };
      }

      tx.update(orderRef, {
        incidents: nextIncidents,
        incidentRefundCommitments: commitments,
        incidentRefundCommittedCents: totalCommitted,
        updatedAt: new Date().toISOString(),
      });
      return { changed: true, incidentRefundCommittedCents: totalCommitted };
    });
  },
);

/**
 * Snapshot legacy incident obligations before a client appends history. Rules
 * freeze incident edits until this Admin transaction establishes the reserve.
 */
export const ensureOrderIncidentCommitmentSnapshot = onCall(
  CALLABLE_OPTIONS,
  async (req) => {
    if (!req.auth?.uid) throw new HttpsError("unauthenticated", "Inicia sesión.");
    const { storeId, orderId } = req.data ?? {};
    if (typeof storeId !== "string" || !storeId || typeof orderId !== "string" || !orderId) {
      throw new HttpsError("invalid-argument", "Faltan los datos del pedido.");
    }
    const db = getFirestore();
    const orderRef = db.collection("orders").doc(orderId);
    const storeRef = db.collection("adminStores").doc(storeId);
    return db.runTransaction(async (tx) => {
      const [orderSnap, storeSnap] = await Promise.all([tx.get(orderRef), tx.get(storeRef)]);
      if (!orderSnap.exists) throw new HttpsError("not-found", "No se encontró el pedido.");
      const order = orderSnap.data();
      if (order.storeId !== storeId) throw new HttpsError("permission-denied", "El pedido pertenece a otra tienda.");
      if (!isPlatformAdmin(req.auth) && storeSnap.get("ownerUid") !== req.auth.uid
        && !(storeSnap.get("memberUids") ?? []).includes(req.auth.uid)) {
        throw new HttpsError("permission-denied", "No tienes acceso a esta tienda.");
      }
      if (Object.hasOwn(order, "incidentRefundCommittedCents")) {
        return { incidentRefundCommittedCents: scalarCommitment(order, order.incidentRefundCommitments ?? {}) };
      }
      const incidents = Array.isArray(order.incidents) ? order.incidents : [];
      const commitments = commitmentsFor(order, incidents);
      const totalCommitted = scalarCommitment(order, commitments);
      tx.update(orderRef, {
        incidentRefundCommitments: commitments,
        incidentRefundCommittedCents: totalCommitted,
        updatedAt: new Date().toISOString(),
      });
      return { incidentRefundCommittedCents: totalCommitted };
    });
  },
);
