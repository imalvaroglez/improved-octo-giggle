import { onCall, HttpsError } from "firebase-functions/v2/https";
import { getFirestore, FieldValue } from "firebase-admin/firestore";

const PLATFORM_ADMIN_EMAILS = new Set([
  "admin@store.os",
  "imalvaroglez@gmail.com",
]);
const MAX_AMOUNT_CENTS = 900000000000000;
const INHERITED_DEPOSIT_PAYMENT_ID = "inherited_deposit";

function isPlatformAdmin(auth) {
  const email = normalizePlatformEmail(auth?.token?.email);
  return auth?.token?.email_verified === true && PLATFORM_ADMIN_EMAILS.has(email);
}

// Keep in sync with normalizeEmail in the app and canonicalEmail in Firestore rules.
function normalizePlatformEmail(value) {
  const email = String(value ?? "").trim().toLowerCase();
  const separator = email.lastIndexOf("@");
  if (separator < 0) return email;
  const local = email.slice(0, separator);
  const domain = email.slice(separator + 1);
  if (domain !== "gmail.com" && domain !== "googlemail.com") return email;
  return `${local.replaceAll(".", "")}@gmail.com`;
}

function committedIncidentRefundCents(incidents) {
  if (!Array.isArray(incidents)) return 0;
  let total = 0;
  for (const incident of incidents) {
    if ((incident?.events ?? []).some((event) => event?.kind === "closed_no_change")) continue;
    const resolution = incident?.resolution;
    if (!resolution) continue;
    let amount = 0;
    if (typeof resolution.refundOwedCents === "number") {
      if (!Number.isSafeInteger(resolution.refundOwedCents)) {
        throw new HttpsError("failed-precondition", "Los importes de incidencias no permiten validar esta devolución.");
      }
      amount = Math.max(0, resolution.refundOwedCents);
    } else if (resolution.kind === "refund") {
      const unit = typeof resolution.refundUnitPriceCents === "number"
        && Number.isSafeInteger(resolution.refundUnitPriceCents)
        && resolution.refundUnitPriceCents > 0
        ? resolution.refundUnitPriceCents
        : 0;
      const rawQuantity = typeof incident.quantity === "number" && Number.isFinite(incident.quantity)
        ? incident.quantity
        : 1;
      amount = unit * Math.max(1, Math.round(rawQuantity || 1));
    }
    total += amount;
    if (!Number.isSafeInteger(total)) {
      throw new HttpsError("failed-precondition", "Los importes de incidencias exceden la precisión admitida.");
    }
  }
  return total;
}

function incidentCommitments(incidents) {
  if (!Array.isArray(incidents)) return {};
  return Object.fromEntries(incidents.map((incident) => [
    incident?.id,
    committedIncidentRefundCents([incident]),
  ]).filter(([id]) => typeof id === "string" && id.length > 0));
}

function todayInMexico() {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Mexico_City",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());
  const value = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${value.year}-${value.month}-${value.day}`;
}

function validEffectiveDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime())
    && parsed.toISOString().slice(0, 10) === value
    && value <= todayInMexico();
}

function validateRequest(data) {
  const { storeId, orderId, paymentId, method, date, note } = data ?? {};
  const amountCents = data?.amountCents;
  if (typeof storeId !== "string" || !storeId) throw new HttpsError("invalid-argument", "Falta la tienda.");
  if (typeof orderId !== "string" || !orderId) throw new HttpsError("invalid-argument", "Falta el pedido.");
  if (typeof paymentId !== "string" || !paymentId || paymentId.includes("/") || paymentId === INHERITED_DEPOSIT_PAYMENT_ID) {
    throw new HttpsError("invalid-argument", "El identificador de devolución no es válido.");
  }
  if (!Number.isSafeInteger(amountCents) || amountCents <= 0 || amountCents > MAX_AMOUNT_CENTS) {
    throw new HttpsError("invalid-argument", "El importe de la devolución no es válido.");
  }
  if (method !== "cash" && method !== "transfer") {
    throw new HttpsError("invalid-argument", "Selecciona un método de devolución.");
  }
  if (!validEffectiveDate(date)) throw new HttpsError("invalid-argument", "La fecha de devolución no es válida.");
  if (typeof note !== "string" || !note.trim()) throw new HttpsError("invalid-argument", "Escribe el motivo de la devolución.");
  return { storeId, orderId, paymentId, amountCents, method, date, note: note.trim() };
}

/**
 * Register a refund on a cancelled order through a trusted transaction.
 * Firestore rules cannot safely calculate incident commitments or credit
 * already consumed by other orders, so all client writes for this shape are
 * denied and the complete ceiling is checked here against fresh documents.
 */
export const refundCancelledOrder = onCall(
  {
    region: "us-east1",
    maxInstances: 3,
    retry: false,
    memory: "256MiB",
    timeoutSeconds: 30,
    minInstances: 0,
  },
  async (req) => {
    const uid = req.auth?.uid;
    if (!uid) throw new HttpsError("unauthenticated", "Inicia sesión.");
    const platformEmail = normalizePlatformEmail(req.auth?.token?.email);
    const claimsPlatformAdmin = PLATFORM_ADMIN_EMAILS.has(platformEmail);
    if (claimsPlatformAdmin && req.auth?.token?.email_verified !== true) {
      throw new HttpsError("permission-denied", "Verifica el correo de la plataforma.");
    }
    const input = validateRequest(req.data);
    const platformAdmin = isPlatformAdmin(req.auth);
    const db = getFirestore();
    const orderRef = db.collection("orders").doc(input.orderId);
    const paymentRef = orderRef.collection("payments").doc(input.paymentId);
    const storeRef = db.collection("adminStores").doc(input.storeId);

    return db.runTransaction(async (tx) => {
      const [orderSnap, paymentSnap, storeSnap] = await Promise.all([
        tx.get(orderRef),
        tx.get(paymentRef),
        platformAdmin ? Promise.resolve(null) : tx.get(storeRef),
      ]);
      if (!orderSnap.exists) throw new HttpsError("not-found", "No se encontró el pedido.");
      const order = orderSnap.data();
      if ((order.storeId ?? "") !== input.storeId) {
        throw new HttpsError("permission-denied", "El pedido pertenece a otra tienda.");
      }
      if (!platformAdmin && storeSnap?.get("ownerUid") !== uid) {
        throw new HttpsError("permission-denied", "Solo la dueña de la tienda puede registrar la devolución de un pedido cancelado.");
      }
      if ((order.orderStatus ?? order.status ?? "") !== "cancelled") {
        throw new HttpsError("failed-precondition", "Este pedido ya no está cancelado. Vuelve a abrir los cobros antes de registrar la devolución.");
      }

      if (paymentSnap.exists) {
        const saved = paymentSnap.data();
        if (saved.createdBy !== uid || saved.amountCents !== -input.amountCents
          || saved.method !== input.method || saved.date !== input.date
          || (saved.note ?? "") !== input.note) {
          throw new HttpsError("already-exists", "Este intento ya tiene otros datos guardados. Revisa los cobros antes de continuar.");
        }
        if (!Object.hasOwn(order, "incidentRefundCommittedCents")) {
          const commitments = incidentCommitments(order.incidents);
          tx.update(orderRef, {
            incidentRefundCommitments: commitments,
            incidentRefundCommittedCents: committedIncidentRefundCents(order.incidents),
          });
        }
        return { paymentId: input.paymentId, alreadyRegistered: true };
      }

      const receivedCents = order.paymentsReceivedCents;
      const consumedCents = order.creditConsumedCents ?? 0;
      if (!Number.isSafeInteger(receivedCents) || receivedCents < 0
        || !Number.isSafeInteger(consumedCents) || consumedCents < 0) {
        throw new HttpsError("failed-precondition", "Los cobros del pedido no tienen una precisión válida. Revisa el pedido antes de continuar.");
      }
      const committedCents = Object.hasOwn(order, "incidentRefundCommittedCents")
        ? order.incidentRefundCommittedCents
        : committedIncidentRefundCents(order.incidents);
      if (!Number.isSafeInteger(committedCents) || committedCents < 0) {
        throw new HttpsError("failed-precondition", "El compromiso de devolución por incidencias no tiene una precisión válida.");
      }
      const availableCents = Math.max(0, receivedCents - committedCents - consumedCents);
      if (input.amountCents > availableCents) {
        throw new HttpsError(
          "failed-precondition",
          `La devolución excede el importe disponible. Puedes restar hasta $${(availableCents / 100).toFixed(2)}.`,
        );
      }

      const previousRevision = order.paymentsRevision ?? 0;
      if (!Number.isSafeInteger(previousRevision) || previousRevision < 0
        || !Number.isSafeInteger(previousRevision + 1)) {
        throw new HttpsError("failed-precondition", "La versión de cobros del pedido no es válida.");
      }
      const createdAt = new Date().toISOString();
      tx.set(paymentRef, {
        id: input.paymentId,
        orderId: input.orderId,
        storeId: input.storeId,
        date: input.date,
        method: input.method,
        kind: "adjustment",
        amount: -input.amountCents / 100,
        amountCents: -input.amountCents,
        note: input.note,
        createdAt,
        createdBy: uid,
      });
      tx.update(orderRef, {
        paymentsReceivedCents: FieldValue.increment(-input.amountCents),
        lastPaymentId: input.paymentId,
        paymentsRevision: FieldValue.increment(1),
        updatedAt: createdAt,
        ...(!Object.hasOwn(order, "incidentRefundCommittedCents") ? {
          incidentRefundCommitments: incidentCommitments(order.incidents),
          incidentRefundCommittedCents: committedCents,
        } : {}),
      });
      return { paymentId: input.paymentId, alreadyRegistered: false };
    });
  },
);
