import { onCall, HttpsError } from "firebase-functions/v2/https";
import { getFirestore } from "firebase-admin/firestore";

const shareOrder = [
  { key: "ferCents", share: 0.5 },
  { key: "oliviaCents", share: 0.3 },
  { key: "investorCents", share: 0.2 },
];

function expectedSplit(totalCents) {
  const floors = shareOrder.map(({ share }) => Math.floor(totalCents * share));
  let remainder = totalCents - floors.reduce((sum, value) => sum + value, 0);
  const order = shareOrder.map(({ key, share }, index) => ({ key, index, fraction: totalCents * share - floors[index] }))
    .sort((a, b) => b.fraction - a.fraction || a.index - b.index);
  const result = { ferCents: 0, oliviaCents: 0, investorCents: 0 };
  for (const row of order) {
    if (!remainder) break;
    result[row.key] += 1;
    remainder -= 1;
  }
  shareOrder.forEach(({ key }, index) => { result[key] += floors[index]; });
  return result;
}

function sameSplit(actual, expected) {
  return actual && shareOrder.every(({ key }) => Number.isSafeInteger(actual[key]) && actual[key] === expected[key]);
}

function latestByPeriod(closes) {
  const latest = new Map();
  for (const close of closes) {
    const previous = latest.get(close.period);
    if (!previous || close.version > previous.version) latest.set(close.period, close);
  }
  return [...latest.values()];
}

export const authorizeProfitDistribution = onCall(
  { region: "us-east1", maxInstances: 3, retry: false, memory: "256MiB", timeoutSeconds: 30, minInstances: 0 },
  async (req) => {
    if (!req.auth) throw new HttpsError("unauthenticated", "Inicia sesión.");
    const input = req.data ?? {};
    const { storeId, period, closeId, intentId, authorizedAmountCents } = input;
    if (typeof storeId !== "string" || !storeId || storeId.includes("/") ||
      !/^\d{4}-(0[1-9]|1[0-2])$/.test(period ?? "") || typeof closeId !== "string" || !closeId || closeId.includes("/") ||
      typeof intentId !== "string" || !/^[A-Za-z0-9_-]{1,100}$/.test(intentId) ||
      !Number.isSafeInteger(authorizedAmountCents) || authorizedAmountCents <= 0) {
      throw new HttpsError("invalid-argument", "Revisa el periodo, la evidencia y el importe.");
    }
    const split = expectedSplit(authorizedAmountCents);
    if (!sameSplit(input.split, split)) {
      throw new HttpsError("invalid-argument", "El reparto no coincide con los porcentajes autorizados.");
    }

    const db = getFirestore();
    const storeRef = db.collection("adminStores").doc(storeId);
    const closeRef = db.collection("closes").doc(closeId);
    const distributionRef = db.collection("profitDistributions").doc(`${storeId}__${period}__${intentId}`);
    const closesQuery = db.collection("closes").where("storeId", "==", storeId);
    const distributionsQuery = db.collection("profitDistributions").where("storeId", "==", storeId).where("period", "==", period);

    return db.runTransaction(async (tx) => {
      const [storeSnap, closeSnap, closesSnap, distributionsSnap, existingSnap] = await Promise.all([
        tx.get(storeRef), tx.get(closeRef), tx.get(closesQuery), tx.get(distributionsQuery), tx.get(distributionRef),
      ]);
      if (!storeSnap.exists || storeSnap.get("ownerUid") !== req.auth.uid) {
        throw new HttpsError("permission-denied", "Solo la dueña de esta tienda puede autorizar el reparto.");
      }
      if (!closeSnap.exists || closeSnap.get("storeId") !== storeId || closeSnap.get("period") !== period || closeSnap.get("state") !== "closed") {
        throw new HttpsError("failed-precondition", "El cierre oficial de este periodo ya no está disponible.");
      }
      if (existingSnap.exists) {
        const saved = existingSnap.data();
        if (saved.authorizedAmountCents !== authorizedAmountCents || saved.closeId !== closeId ||
          saved.authorizedByUid !== req.auth.uid || !sameSplit(saved.split, split)) {
          throw new HttpsError("already-exists", "Este intento ya se usó con otro importe.");
        }
        return { id: distributionRef.id };
      }

      const latest = latestByPeriod(closesSnap.docs.map((snapshot) => snapshot.data()));
      const currentClose = latest.find((candidate) => candidate.period === period);
      if (!currentClose || currentClose.id !== closeId) {
        throw new HttpsError("failed-precondition", "El cierre cambió. Vuelve a revisar el periodo.");
      }
      const losses = latest.filter((candidate) => candidate.period < period)
        .reduce((sum, candidate) => sum + Math.max(0, -(candidate.totals?.operatingResultCents ?? 0)), 0);
      const result = currentClose.totals?.operatingResultCents;
      if (!Number.isSafeInteger(result) || !Number.isSafeInteger(losses)) {
        throw new HttpsError("failed-precondition", "El resultado del cierre no se puede verificar.");
      }
      const baseCents = Math.max(0, result - Math.min(Math.max(0, losses), Math.max(0, result)));
      const alreadyAuthorized = distributionsSnap.docs.reduce((sum, snapshot) => sum + (snapshot.get("authorizedAmountCents") ?? 0), 0);
      if (!Number.isSafeInteger(alreadyAuthorized) || !Number.isSafeInteger(alreadyAuthorized + authorizedAmountCents) ||
        alreadyAuthorized + authorizedAmountCents > baseCents) {
        throw new HttpsError("failed-precondition", "El importe supera la utilidad pendiente de este cierre.");
      }

      const now = new Date().toISOString();
      tx.create(distributionRef, {
        id: distributionRef.id, intentId, storeId, period, closeId, authorizedAmountCents, split,
        status: "authorized", authorizedByUid: req.auth.uid, authorizedAt: now, createdBy: req.auth.uid, createdAt: now,
      });
      return { id: distributionRef.id };
    });
  }
);
