// Point names are coordinated only on administrative identity changes.
import { onCall, HttpsError } from "firebase-functions/v2/https";
import { getFirestore } from "firebase-admin/firestore";

const PLATFORM_ADMIN_EMAILS = new Set(["admin@store.os", "imalvaroglez@gmail.com"]);

function isDocumentId(id) {
  return typeof id === "string" && id.length > 0 && id !== "." && id !== ".." && !id.includes("/");
}

// Characters that draw nothing, whatever their Unicode class: format and
// control characters (whitespace excluded: it collapses in comparable names),
// unassigned/surrogates, variation selectors and the Hangul fillers (letters
// on paper only — a card full of them is a blank card). Families come from
// Unicode PROPERTIES (\p{Cf}, \p{Variation_Selector} — VS are category Mn,
// which is why "Cf + manual ranges" kept missing members like U+180F, the
// #611 return cause), plus the explicit Mn joiners (034F, 17B4, 17B5) and
// the fillers that only look blank. They
// never make two names different, and a name made only of them is no name at
// all. Mirrors hasVisibleText in src/lib/text.ts (#611);
// src/lib/text-server-parity.test.ts pins both to the same battery.
const FORMATTING = /[\u0000-\u0008\u000E-\u001F\u007F\u0080-\u009F\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Variation_Selector}\u034F\u17B4\u17B5\u115F\u1160\u3164\uFFA0\u2800]/gu;

// What the operator reads: the letters, without anything invisible.
function readableName(name) {
  return name.normalize("NFC").replace(FORMATTING, "").trim();
}

// Names differ by their letters: not by case, nor by how much whitespace sits
// between words (two spaces, a non-breaking space, a tab or a line break all
// draw the same label in the list).
function comparableName(name) {
  return readableName(name).replace(/\s+/g, " ").toLocaleLowerCase("es-MX");
}

// Writers of one store take turns with a ticket: every write creates the NEXT
// numbered ticket of the store under a create precondition, so two writers that
// read the same revision cannot both commit — the second one is refused at once
// and starts over with fresh reads. Nothing that is written is read inside the
// transaction: in the emulator a document read by a read-write transaction
// stays locked until it commits, so concurrent read-then-write of a shared
// document only resolved after a lock timeout of seconds, and the SDK's own
// retry of that transaction could be rejected ("Transaction is invalid or
// closed"), which reached the operator as "internal".
// Tickets are never reused: a writer that read an old revision can't create a
// ticket that already existed.
const WRITE_ATTEMPTS = 8;
// Status codes of a lost race or a transient failure of the transaction.
const CONTENTION_CODES = new Set([10, 6, 409, 1, 2, 4, 13, 14, 16, 8]);
const LOST_RACE_CODES = new Set([10, 6, 409]);

function isLostRace(error) {
  return typeof error?.code === "number" && (LOST_RACE_CODES.has(error.code) ||
    (error.code === 3 && /transaction/i.test(String(error.message))));
}

function isContention(error) {
  return typeof error?.code === "number" && (CONTENTION_CODES.has(error.code) || isLostRace(error));
}

// Each round is a FRESH transaction after a short jittered pause; a race that
// persists ends in a clear, bounded answer.
async function runSettled(round) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await round();
    } catch (error) {
      if (!isContention(error)) throw error;
      if (attempt >= WRITE_ATTEMPTS) {
        if (!isLostRace(error)) throw error;
        throw new HttpsError("aborted", "Otro cambio de puntos está en curso. Espera un momento y vuelve a intentar.");
      }
      // The jitter keeps racing writers from retrying in lockstep.
      await new Promise((resolve) => setTimeout(resolve, 50 + Math.floor(Math.random() * 150)));
    }
  }
}

export const savePointIdentity = onCall(
  { region: "us-east1", maxInstances: 3, retry: false, memory: "256MiB", timeoutSeconds: 30, minInstances: 0 },
  async (req) => {
    if (!req.auth) throw new HttpsError("unauthenticated", "Inicia sesión.");

    const { action, storeId, pointId, expectedName, priceTierId } = req.data ?? {};
    const name = typeof req.data?.name === "string" ? req.data.name.trim() : "";
    if (!isDocumentId(storeId) || !isDocumentId(pointId) || !readableName(name)) {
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
    const identity = store.collection("pointIdentity");
    const revisionRef = identity.doc("revision");
    const tickets = identity.doc("tickets").collection("tickets");
    const points = db.collection("points");
    const point = points.doc(pointId);
    const key = comparableName(name);
    const email = String(req.auth.token.email ?? "").toLowerCase();
    // #610: platform emails only count with a VERIFIED token (same as
    // firestore.rules); an unverified claimant falls to plain membership.
    const platformAdmin = PLATFORM_ADMIN_EMAILS.has(email) && req.auth.token.email_verified === true;

    return runSettled(async () => {
      // Plain reads hold no lock past themselves; the ticket decides who commits.
      const [revisionDoc, activeNames] = await Promise.all([
        revisionRef.get(),
        points.where("storeId", "==", storeId).where("active", "==", true).select("name").get(),
      ]);
      const revision = Number(revisionDoc.get("revision")) || 0;
      // Project only names, including older points without auxiliary fields.
      const candidates = activeNames.docs
        .filter((candidate) => candidate.id !== pointId && typeof candidate.get("name") === "string" &&
          comparableName(candidate.get("name")) === key)
        .map((candidate) => points.doc(candidate.id));

      return db.runTransaction(async (tx) => {
        const membership = await tx.get(store);
        if (!membership.exists || (!platformAdmin &&
          membership.get("ownerUid") !== req.auth.uid &&
          !(membership.get("memberUids") ?? []).includes(req.auth.uid))) {
          throw new HttpsError("permission-denied", "No tienes acceso a esta tienda.");
        }

        const current = (await tx.get(point)).data();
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

        // Names seen before the transaction, confirmed as still taken inside it.
        if (candidates.length) {
          const others = await tx.getAll(...candidates);
          const taken = others.some((other) => other.get("active") === true &&
            typeof other.get("name") === "string" && comparableName(other.get("name")) === key);
          if (taken) throw new HttpsError("already-exists", "Ya existe un punto activo con ese nombre.");
        }

        const updatedAt = new Date().toISOString();
        if (current) {
          tx.update(point, { name, updatedAt });
        } else {
          tx.create(point, {
            name, storeId, active: true, commissionRate: 0.2, createdAt: updatedAt, updatedAt,
            ...(priceTierId ? { priceTierId } : {}),
          });
        }
        tx.create(tickets.doc(String(revision + 1)), { pointId: point.id, name, updatedAt });
        tx.set(revisionRef, { revision: revision + 1 });
        return {
          ...(current ?? {
            storeId, active: true, commissionRate: 0.2, createdAt: updatedAt,
            ...(priceTierId ? { priceTierId } : {}),
          }),
          id: point.id, name, updatedAt,
        };
      }, { maxAttempts: 1 });
    });
  },
);
