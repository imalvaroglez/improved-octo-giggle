// #524 cortes/cobros: TRUSTED point-of-sale operations. Firestore rules deny
// every client write to pointEntries/pointOperations (the Admin SDK bypasses
// rules), so THESE callables are the only way to register a corte, its cobro
// or its anulación. Each callable: authenticates the caller, resolves
// membership, re-derives the WHOLE plan from fresh data inside ONE
// transaction (never trusting client figures — the same math the app's
// preview shows, kept in lockstep by pointCutMathPort.test), and writes the
// entry consumptions + append-only evidence atomically. Idempotent per
// intentId: a retry after success writes nothing.
import { onCall, HttpsError } from "firebase-functions/v2/https";
import { getFirestore, FieldValue } from "firebase-admin/firestore";
import { planCortePort, summarizeCutAllocations } from "./pointCutMath.mjs";
import { ANNUL_FIXED_WRITES, CORRECTION_FIXED_WRITES, MAX_TRANSACTION_WRITES } from "./firestoreBudget.mjs";
import { markPointOperationIntentRefused } from "./pointOperationIntents.mjs";

// Mirrors firestore.rules isAllowlistedSuperAdmin (see applyCredit.mjs).
const PLATFORM_ADMIN_EMAILS = new Set([
  "admin@store.os",
  "imalvaroglez@gmail.com",
]);

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const NO_WRITE_CODES = new Set(["failed-precondition", "invalid-argument", "permission-denied", "not-found", "unauthenticated", "aborted"]);
const COUNTER_REQUIRES_SUPPORT = "No se realizó la operación. El contador de piezas no coincide con los movimientos registrados; requiere revisión de soporte.";

async function requireOperator(tx, db, storeId, auth) {
  const uid = auth?.uid;
  if (!uid) throw new HttpsError("unauthenticated", "Inicia sesión.");
  const email = String(auth?.token?.email ?? "").toLowerCase();
  // #610: a platform email only counts when the token proves it VERIFIED —
  // the same condition firestore.rules demands from super_admin. An
  // unverified account claiming the address falls through to membership.
  if (PLATFORM_ADMIN_EMAILS.has(email) && auth?.token?.email_verified === true) return;
  // Keep authorization in the same transaction as the movement. A concurrent
  // membership revocation then conflicts and retries against the new record.
  const snap = await tx.get(db.collection("adminStores").doc(storeId));
  const members = snap.get("memberUids") ?? [];
  const owner = snap.get("ownerUid");
  if (!members.includes(uid) && owner !== uid) {
    throw new HttpsError("permission-denied", "No tienes acceso a esta tienda.");
  }
}

function isRealDate(text) {
  if (typeof text !== "string" || !DATE_RE.test(text)) return false;
  const [y, m, d] = text.split("-").map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}

function isoNow() {
  return new Date().toISOString();
}

async function readPoint(tx, db, storeId, pointId) {
  const snap = await tx.get(db.collection("points").doc(pointId));
  if (!snap.exists || (snap.get("storeId") ?? "") !== storeId) {
    throw new HttpsError("not-found", "No se encontró el punto de venta de esta tienda.");
  }
  if (snap.get("active") === false) {
    throw new HttpsError("failed-precondition", "El punto de venta está desactivado.");
  }
  return snap;
}

/** #598: the selection travels as the allocations the operator reviewed. A
 * malformed expectation is refused as an argument, never compared as if it
 * were one. */
function validExpectedGroups(groups) {
  return Array.isArray(groups) && groups.every((group) =>
    Number.isSafeInteger(group?.lineIndex) && Array.isArray(group?.allocations) &&
    group.allocations.every((allocation) =>
      typeof allocation?.entryId === "string" && Number.isSafeInteger(allocation.quantity) && allocation.quantity > 0));
}

function cutIntentPayload({ effectiveDate, commissionRate, commissionRateDecimal, observations, lines, writeOffs, expectedSaleAllocations, expectedWriteOffAllocations }) {
  const lineKey = (line) => [line.productId, line.variantId ?? "", line.markedPriceCents, line.soldQty];
  const writeOffKey = (line) => [line.productId, line.variantId ?? "", line.qty, line.reason];
  const allocationGroupsKey = (groups) => groups.map((group) => [
    group.lineIndex, group.allocations.map(({ entryId, quantity }) => [entryId, quantity]),
  ]);
  return JSON.stringify({
    effectiveDate,
    commissionRate,
    commissionRateDecimal: commissionRateDecimal ?? "",
    observations: observations?.trim() ?? "",
    lines: lines.map(lineKey),
    writeOffs: writeOffs.map(writeOffKey),
    expectedSaleAllocations: allocationGroupsKey(expectedSaleAllocations),
    expectedWriteOffAllocations: allocationGroupsKey(expectedWriteOffAllocations),
  });
}

function savedCutIntentPayload(saved) {
  const payload = saved.get("intentPayload") ?? cutIntentPayload({
    effectiveDate: saved.get("effectiveDate"),
    commissionRate: saved.get("commissionRate"),
    commissionRateDecimal: saved.get("commissionRateDecimal"),
    observations: saved.get("observations") ?? "",
    lines: saved.get("lines") ?? [],
    writeOffs: saved.get("writeOffs") ?? [],
    expectedSaleAllocations: saved.get("saleAllocations") ?? [],
    expectedWriteOffAllocations: saved.get("writeOffAllocations") ?? [],
  });
  return normalizeCutIntentPayload(payload);
}

// Old cuts persisted the same intent before commissionRateDecimal existed.
// Normalize that one absent field so an identical retry stays idempotent.
function normalizeCutIntentPayload(payload) {
  const value = JSON.parse(payload);
  if (Object.hasOwn(value, "commissionRateDecimal")) return payload;
  const { effectiveDate, commissionRate, ...rest } = value;
  return JSON.stringify({ effectiveDate, commissionRate, commissionRateDecimal: "", ...rest });
}

function validateLines(lines, writeOffs) {
  for (const line of lines ?? []) {
    if (typeof line?.productId !== "string" || !line.productId) {
      throw new HttpsError("invalid-argument", "Cada línea de venta necesita su producto.");
    }
    if (!Number.isSafeInteger(line.markedPriceCents) || line.markedPriceCents <= 0) {
      throw new HttpsError("invalid-argument", "Cada línea de venta necesita el precio marcado de las piezas vendidas.");
    }
    if (!Number.isSafeInteger(line.soldQty) || line.soldQty <= 0) {
      throw new HttpsError("invalid-argument", "La cantidad vendida debe ser entera y mayor a cero.");
    }
  }
  for (const writeOff of writeOffs ?? []) {
    if (typeof writeOff?.productId !== "string" || !writeOff.productId) {
      throw new HttpsError("invalid-argument", "Cada baja necesita su producto.");
    }
    if (!Number.isSafeInteger(writeOff.qty) || writeOff.qty <= 0) {
      throw new HttpsError("invalid-argument", "Cada baja necesita una cantidad mayor a cero.");
    }
    if (typeof writeOff.reason !== "string" || !writeOff.reason.trim()) {
      throw new HttpsError("invalid-argument", "Cada baja necesita su motivo.");
    }
  }
}

async function validateCutProducts(tx, db, storeId, lines, writeOffs) {
  const requested = [...lines, ...writeOffs];
  const ids = [...new Set(requested.map((line) => line.productId))];
  const snaps = await Promise.all(ids.map((id) => tx.get(db.collection("products").doc(id))));
  const products = new Map(ids.map((id, index) => [id, snaps[index]]));
  for (const line of requested) {
    const product = products.get(line.productId);
    if (!product?.exists || product.get("storeId") !== storeId) {
      throw new HttpsError("failed-precondition", "El producto del corte ya no pertenece a esta tienda.");
    }
    if (product.get("status") === "archived") {
      throw new HttpsError("failed-precondition", "El producto está archivado y ya no se puede usar en este corte.");
    }
    const variants = Array.isArray(product.get("variants")) ? product.get("variants") : [];
    if (variants.length > 0 && !line.variantId) {
      throw new HttpsError("failed-precondition", "La línea necesita el color elegido del diseño.");
    }
    if (line.variantId && !variants.some((variant) => variant?.id === line.variantId)) {
      throw new HttpsError("failed-precondition", "La variante elegida ya no existe en el diseño del producto.");
    }
  }
}

/**
 * Register a point's corte (visit): sold quantities + write-offs + the
 * confirmed commission rate, on an EFFECTIVE date (the month that collects
 * the sale, even when the payment lands later).
 * data: { storeId, pointId, intentId, effectiveDate, commissionRate,
 *         commissionRateDecimal?,
 *         lines: [{productId, variantId?, markedPriceCents, soldQty}],
 *         writeOffs: [{productId, variantId?, qty, reason}] }
 */
// #524 QA dictamen (mayor): the store's AUTHORIZED monthly closes — read
// INSIDE each transaction so a close that lands mid-flight is honored.
async function sealedPeriods(tx, db, storeId) {
  const snap = await tx.get(db.collection("closes").where("storeId", "==", storeId));
  return new Set(snap.docs.map((doc) => (doc.get("period") ?? doc.get("month"))).filter(Boolean));
}

function assertOpenPeriod(sealed, isoDate, message) {
  const period = String(isoDate ?? "").slice(0, 7);
  if (!isRealDate(isoDate)) throw new HttpsError("failed-precondition", "La fecha efectiva de este movimiento requiere revisión.");
  if (sealed.has(period)) {
    throw new HttpsError("failed-precondition", `Ese mes ya está cerrado y autorizado; no se puede ${message}.`);
  }
}

function bumpPointCloseRevision(tx, db, storeId, date) {
  const period = date.slice(0, 7);
  const ref = db.collection("adminStores").doc(storeId).collection("pointCloseRevisions").doc(period);
  tx.set(ref, { revision: FieldValue.increment(1) }, { merge: true });
}

/** #599: the corte's commission — the historic stored number, or the exact
 * decimal text the client sends alongside it (it must read the same as the
 * number). Zero is valid. Returns what the exact math consumes. */
function requireCutCommission(rate, decimal) {
  if (typeof rate !== "number" || !Number.isFinite(rate) || rate < 0 || rate > 1) {
    throw new HttpsError("invalid-argument", "La comisión debe estar entre 0% y 100%.");
  }
  if (decimal !== undefined && (typeof decimal !== "string" ||
    !/^(?:0(?:\.\d{1,26})?|1(?:\.0{1,26})?)$/.test(decimal) || Number(decimal) !== rate)) {
    throw new HttpsError("invalid-argument", "Revisa el porcentaje de comisión.");
  }
  return decimal ?? rate;
}

export const registerPointCut = onCall(
  { region: "us-east1", maxInstances: 3, retry: false, memory: "256MiB", timeoutSeconds: 30, minInstances: 0 },
  async (req) => {
    const { storeId, pointId, intentId, effectiveDate, commissionRate, commissionRateDecimal, observations, expectedSaleAllocations, expectedWriteOffAllocations } = req.data ?? {};
    const lines = Array.isArray(req.data?.lines) ? req.data.lines : [];
    const writeOffs = Array.isArray(req.data?.writeOffs) ? req.data.writeOffs : [];
    if (typeof storeId !== "string" || !storeId) throw new HttpsError("invalid-argument", "Falta la tienda.");
    if (typeof pointId !== "string" || !pointId) throw new HttpsError("invalid-argument", "Falta el punto de venta.");
    if (typeof intentId !== "string" || !intentId) throw new HttpsError("invalid-argument", "Falta el identificador de intento.");
    if (!isRealDate(effectiveDate)) throw new HttpsError("invalid-argument", "La fecha efectiva del corte no es una fecha real.");
    const effectiveRate = requireCutCommission(commissionRate, commissionRateDecimal);
    if (lines.length === 0 && writeOffs.length === 0) {
      throw new HttpsError("invalid-argument", "El corte no tiene ventas ni bajas.");
    }
    if (observations !== undefined && (typeof observations !== "string" || observations.length > 500)) {
      throw new HttpsError("invalid-argument", "Las observaciones admiten hasta 500 caracteres.");
    }
    validateLines(lines, writeOffs);
    if (!validExpectedGroups(expectedSaleAllocations) || !validExpectedGroups(expectedWriteOffAllocations)) {
      throw new HttpsError("invalid-argument", "Revisa las entradas seleccionadas.");
    }
    const intentPayload = cutIntentPayload({
      effectiveDate, commissionRate, commissionRateDecimal, observations, lines, writeOffs, expectedSaleAllocations, expectedWriteOffAllocations,
    });

    const db = getFirestore();
    const opId = `corte_${intentId}`;
    try {
      return await db.runTransaction(async (tx) => {
      await requireOperator(tx, db, storeId, req.auth);
      // Idempotency first: this exact intent already landed → nothing to do.
      const opRef = db.collection("pointOperations").doc(opId);
      const saved = await tx.get(opRef);
      if (saved.exists) {
        checkIntent(saved, storeId, pointId);
        if (savedCutIntentPayload(saved) !== intentPayload) {
          const units = (saved.get("lines") ?? []).reduce((sum, line) => sum + line.soldQty, 0) +
            (saved.get("writeOffs") ?? []).reduce((sum, writeOff) => sum + writeOff.qty, 0);
          return {
            registered: false,
            alreadyRegistered: false,
            intentMismatch: true,
            existingOperation: { id: opId, units },
          };
        }
        return { registered: false, alreadyRegistered: true, corteId: opId, totals: saved.get("totals") };
      }
      // #524 QA r2/M1: idempotency runs BEFORE the sealed-month guard — a
      // retry of the SAME intent after the month got sealed answers
      // idempotently, never with the sealed rejection.
      const sealed = await sealedPeriods(tx, db, storeId);
      assertOpenPeriod(sealed, effectiveDate, "registrar un corte de un mes cerrado");
      await readPoint(tx, db, storeId, pointId);

      // Fresh evidence — the plan is re-derived server-side, never trusted.
      const entriesSnap = await tx.get(db.collection("pointEntries").where("pointId", "==", pointId));
      const entries = entriesSnap.docs
        .filter((docSnap) => docSnap.get("storeId") === storeId)
        .map((docSnap) => ({ ...docSnap.data(), id: docSnap.id }));
      await validateCutProducts(tx, db, storeId, lines, writeOffs);
      const plan = planCortePort(entries, lines, writeOffs, effectiveRate, effectiveDate);
      if (plan.errors.length > 0) {
        throw new HttpsError("failed-precondition", plan.errors.join(" "));
      }

      for (const [expectedGroups, groups] of [
        [expectedSaleAllocations, plan.saleAllocations], [expectedWriteOffAllocations, plan.writeOffAllocations],
      ]) {
        const allocationKeys = (groups) => groups.map((group) => [
          group.lineIndex, group.allocations.map(({ entryId, quantity }) => [entryId, quantity]),
        ]);
        if (JSON.stringify(allocationKeys(expectedGroups)) !== JSON.stringify(allocationKeys(groups))) {
          throw new HttpsError("failed-precondition", "Cambió el inventario del corte. Vuelve a la selección y revisa las piezas antes de confirmar.");
        }
      }

      const at = isoNow();
      const by = req.auth.uid;
      // Sales before write-offs is already the plan's order; each allocation
      // lands on ITS entry (the FIFO evidence #524 demands).
      const consumption = new Map();
      for (const group of [...plan.saleAllocations, ...plan.writeOffAllocations]) {
        for (const allocation of group.allocations) {
          consumption.set(allocation.entryId, (consumption.get(allocation.entryId) ?? 0) + allocation.quantity);
        }
      }
      for (const [entryId, quantity] of consumption) {
        const entryDoc = entriesSnap.docs.find((docSnap) => docSnap.id === entryId);
        tx.update(entryDoc.ref, {
          consumedQty: FieldValue.increment(quantity),
          updatedAt: at,
        });
      }
      const totals = plan.totals;
      tx.set(opRef, {
        id: opId,
        storeId,
        pointId,
        kind: "corte",
        intentionId: intentId,
        effectiveDate,
        ...(observations?.trim() ? { observations: observations.trim() } : {}),
        commissionRate,
        ...(commissionRateDecimal === undefined ? {} : { commissionRateDecimal }),
        lines,
        writeOffs,
        intentPayload,
        saleAllocations: plan.saleAllocations,
        writeOffAllocations: plan.writeOffAllocations,
        totals,
        // A zero net needs no collection trip; anything else waits for its
        // cobro (full amount, real date — partials are out of this version).
        status: totals.netCents === 0 ? "sin_cobro" : "pendiente_de_cobro",
        confirmedBy: by,
        confirmedAt: at,
      });
      bumpPointCloseRevision(tx, db, storeId, effectiveDate);
        return { registered: true, corteId: opId, totals };
      });
    } catch (error) {
      if (NO_WRITE_CODES.has(error?.code)) {
        await markPointOperationIntentRefused({ uid: req.auth?.uid, storeId, pointId, kind: "cut", intentId });
      }
      throw error;
    }
  }
);

/**
 * Register the corte's cobro: the FULL net (the issue fixes the proposal),
 * on the REAL date the money arrived, with its method.
 * data: { storeId, pointId, corteId, intentId, method: "cash"|"transfer", date }
 */
export const registerPointCutPayment = onCall(
  { region: "us-east1", maxInstances: 3, retry: false, memory: "256MiB", timeoutSeconds: 30, minInstances: 0 },
  async (req) => {
    const { storeId, pointId, corteId, intentId, method, date } = req.data ?? {};
    if (typeof storeId !== "string" || !storeId) throw new HttpsError("invalid-argument", "Falta la tienda.");
    if (typeof pointId !== "string" || !pointId) throw new HttpsError("invalid-argument", "Falta el punto de venta.");
    if (typeof corteId !== "string" || !corteId) throw new HttpsError("invalid-argument", "Falta el corte.");
    if (typeof intentId !== "string" || !intentId) throw new HttpsError("invalid-argument", "Falta el identificador de intento.");
    if (method !== "cash" && method !== "transfer") throw new HttpsError("invalid-argument", "El medio de cobro no es válido.");
    if (!isRealDate(date)) throw new HttpsError("invalid-argument", "La fecha real del cobro no es una fecha real.");

    const db = getFirestore();
    const paymentOpId = `cobro_${intentId}`;
    const paymentPayload = paymentIntentPayload(corteId, method, date);
    return db.runTransaction(async (tx) => {
      await requireOperator(tx, db, storeId, req.auth);
      const paymentRef = db.collection("pointOperations").doc(paymentOpId);
      const savedPayment = await tx.get(paymentRef);
      if (savedPayment.exists) {
        checkIntent(savedPayment, storeId, pointId, corteId);
        assertSamePayload(savedPayment, paymentPayload);
        return { registered: false, alreadyRegistered: true, amountCents: savedPayment.get("amountCents") };
      }
      // #524 QA r2/M1: idempotency first; the sealed guard follows.
      const sealed = await sealedPeriods(tx, db, storeId);
      assertOpenPeriod(sealed, date, "registrar un cobro de un mes cerrado");
      await readPoint(tx, db, storeId, pointId);

      const corteRef = db.collection("pointOperations").doc(corteId);
      const corteSnap = await tx.get(corteRef);
      if (!corteSnap.exists || corteSnap.get("kind") !== "corte" || corteSnap.get("storeId") !== storeId || corteSnap.get("pointId") !== pointId) {
        throw new HttpsError("not-found", "No se encontró el corte de este punto.");
      }
      const status = corteSnap.get("status");
      if (status === "cobrado") {
        throw new HttpsError("failed-precondition", "Este corte ya tiene su cobro registrado.");
      }
      if (status !== "pendiente_de_cobro") {
        throw new HttpsError("failed-precondition", "Este corte no espera cobro (sin cobro o anulado).");
      }
      const amountCents = corteSnap.get("totals")?.netCents;
      if (!Number.isSafeInteger(amountCents) || amountCents <= 0) {
        throw new HttpsError("failed-precondition", "El corte no tiene un neto por cobrar.");
      }

      const at = isoNow();
      const by = req.auth.uid;
      tx.set(paymentRef, {
        id: paymentOpId,
        storeId,
        pointId,
        kind: "cobro",
        intentionId: intentId,
        corteId,
        amountCents,
        method,
        date,
        intentPayload: paymentPayload,
        confirmedBy: by,
        confirmedAt: at,
      });
      tx.update(corteRef, { status: "cobrado", paymentOperationId: paymentOpId, updatedAt: at });
      bumpPointCloseRevision(tx, db, storeId, date);
      return { registered: true, amountCents, date, method };
    });
  }
);

/**
 * Invariant (#594): once a cut's pieces return, every entry it touched must
 * still back the point's OTHER live movements — the consumption left on the
 * entry (`consumedQty − restored`) has to cover their recorded allocations.
 * Live movements are the cuts that are not annulled (sales + write-offs) and
 * the withdrawals; a withdrawal has no cancel or revert path, so every
 * recorded one is live. A LOWER bound, never an exact match: consumption with
 * no allocation record (older movements) must never refuse a release.
 */
function heldByOtherMovements(entryId, otherMovements) {
  let held = 0;
  for (const op of otherMovements) {
    const allocations = op.kind === "retiro"
      ? op.entryAllocations
      : op.kind === "corte" && op.status !== "anulado"
        ? [...(op.saleAllocations ?? []), ...(op.writeOffAllocations ?? [])].flatMap((group) => group.allocations ?? [])
        : [];
    for (const allocation of allocations ?? []) {
      if (allocation?.entryId === entryId) held += allocation.quantity;
    }
  }
  return held;
}

const PIECES_HELD_BY_OTHERS = "Otras ventas o retiros del punto todavía necesitan las piezas de este corte. Revisa las existencias del punto antes de anularlo o corregirlo.";

/** `otherMovements`: every other operation of this store on the cut's point. */
function readCutAllocations(corte, entries, storeId, pointId, otherMovements) {
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const restored = new Map();
  const invalid = () => new HttpsError("failed-precondition", "El historial de entradas de este corte no coincide con las piezas registradas.");

  function source(lines, groups, quantityOf, requiresPrice) {
    if (!Array.isArray(lines) || !Array.isArray(groups)) throw invalid();
    const byLine = new Map();
    for (const group of groups) {
      const line = lines[group.lineIndex];
      if (!line || byLine.has(group.lineIndex) || !Array.isArray(group.allocations)) throw invalid();
      let units = 0;
      for (const allocation of group.allocations) {
        const { entryId, quantity } = allocation;
        const entry = byId.get(entryId);
        if (!entry || entry.storeId !== storeId || entry.pointId !== pointId ||
          entry.productId !== line.productId || (entry.variantId ?? "") !== (line.variantId ?? "") ||
          (requiresPrice && entry.markedPriceCents !== line.markedPriceCents) ||
          !Number.isSafeInteger(quantity) || quantity < 1) {
          throw new HttpsError("failed-precondition", `No se pudo comprobar la entrada ${entryId} de este corte.`);
        }
        units += quantity;
        restored.set(entryId, (restored.get(entryId) ?? 0) + quantity);
      }
      byLine.set(group.lineIndex, units);
    }
    for (const [index, line] of lines.entries()) {
      if ((byLine.get(index) ?? 0) !== quantityOf(line)) throw invalid();
    }
    return groups;
  }

  const sale = source(corte.lines ?? [], corte.saleAllocations ?? [], (line) => line.soldQty, true);
  const losses = source(corte.writeOffs ?? [], corte.writeOffAllocations ?? [], (line) => line.qty, false);
  if (restored.size === 0) throw invalid();
  for (const [entryId, quantity] of restored) {
    const entry = byId.get(entryId);
    if (!Number.isSafeInteger(entry.consumedQty) || !Number.isSafeInteger(entry.quantity) ||
      entry.consumedQty < quantity || entry.consumedQty > entry.quantity) {
      throw new HttpsError("failed-precondition", COUNTER_REQUIRES_SUPPORT);
    }
    if (entry.consumedQty - quantity < heldByOtherMovements(entryId, otherMovements)) {
      throw new HttpsError("failed-precondition", COUNTER_REQUIRES_SUPPORT);
    }
  }
  return { restored, sale, losses };
}

/** Keep recorded allocations first and report any additional quantity to plan. */
function retainAllocations(originalLines, groups, replacementLines, keyFor, quantityFor) {
  const byKey = new Map();
  for (const group of groups) {
    const key = keyFor(originalLines[group.lineIndex]);
    const allocations = byKey.get(key) ?? [];
    allocations.push(...group.allocations.map((allocation) => ({ ...allocation })));
    byKey.set(key, allocations);
  }
  const retained = [];
  const additional = [];
  for (const [lineIndex, line] of replacementLines.entries()) {
    let remaining = quantityFor(line);
    const allocations = [];
    for (const original of byKey.get(keyFor(line)) ?? []) {
      if (remaining === 0) break;
      const quantity = Math.min(original.quantity, remaining);
      if (quantity === 0) continue;
      allocations.push({ entryId: original.entryId, quantity });
      original.quantity -= quantity;
      remaining -= quantity;
    }
    if (allocations.length > 0) retained.push({ lineIndex, allocations });
    if (remaining > 0) additional.push({ lineIndex, quantity: remaining });
  }
  return { retained, additional };
}

function combineAllocations(retained, planned, originalIndexes) {
  const byLine = new Map();
  const append = (lineIndex, additions) => {
    const quantities = new Map((byLine.get(lineIndex) ?? []).map(({ entryId, quantity }) => [entryId, quantity]));
    for (const { entryId, quantity } of additions) {
      quantities.set(entryId, (quantities.get(entryId) ?? 0) + quantity);
    }
    byLine.set(lineIndex, [...quantities.entries()].map(([entryId, quantity]) => ({ entryId, quantity })));
  };
  for (const group of retained) append(group.lineIndex, group.allocations);
  for (const group of planned) {
    const lineIndex = originalIndexes[group.lineIndex];
    append(lineIndex, group.allocations);
  }
  return [...byLine.entries()].sort(([left], [right]) => left - right)
    .map(([lineIndex, allocations]) => ({ lineIndex, allocations }));
}

function cutSaleKey(line) {
  return JSON.stringify([line.productId, line.variantId ?? "", line.markedPriceCents]);
}

function cutLossKey(line) {
  return JSON.stringify([line.productId, line.variantId ?? "", line.reason.trim()]);
}

// #617: the idempotent answer must match store, point AND payload — a
// repeated intent carrying a different load is refused (already-exists),
// never blessed as "already applied". Saved docs from before the payload
// was stored reconstruct it from their own fields.
function paymentIntentPayload(corteId, method, date) {
  return JSON.stringify({ corteId, method, date });
}

function annulIntentPayload(corteId, motive) {
  return JSON.stringify({ corteId, motive: motive.trim() });
}

function correctionIntentPayload(corteId, lines, writeOffs, motive, observations, commissionRate, commissionRateDecimal) {
  const payload = {
    corteId,
    lines: lines.map((line) => [line.productId, line.variantId ?? "", line.markedPriceCents, line.soldQty]),
    writeOffs: writeOffs.map((line) => [line.productId, line.variantId ?? "", line.qty, line.reason]),
    motive: motive.trim(),
  };
  const note = typeof observations === "string" ? observations.trim() : "";
  if (note) payload.observations = note;
  if (commissionRate !== undefined) {
    payload.commissionRate = commissionRate;
    payload.commissionRateDecimal = commissionRateDecimal ?? "";
  }
  return JSON.stringify(payload);
}

function assertSamePayload(saved, intentPayload, savedReplacement) {
  const stored = saved.get("intentPayload") ?? intentPayloadOfSaved(saved, savedReplacement);
  if (stored !== intentPayload) {
    throw new HttpsError("already-exists", "Esta intención corresponde a otro movimiento.");
  }
}

function intentPayloadOfSaved(saved, savedReplacement) {
  const kind = saved.get("kind");
  if (kind === "cobro") return paymentIntentPayload(saved.get("corteId"), saved.get("method"), saved.get("date"));
  if (kind === "anulacion") return annulIntentPayload(saved.get("corteId"), saved.get("motive"));
  if (kind === "correccion") {
    // Corrections predate stored intent payloads; their replacement corte is
    // the durable source for the corrected quantities and write-offs.
    const lines = saved.get("lines") ?? savedReplacement?.get("lines") ?? [];
    const writeOffs = saved.get("writeOffs") ?? savedReplacement?.get("writeOffs") ?? [];
    return correctionIntentPayload(saved.get("corteId"),
      lines.map((line) => ({ ...line, soldQty: line.soldQty ?? line.qty })),
      writeOffs.map((line) => ({ ...line })),
      saved.get("motive"), saved.get("observations"),
      saved.get("commissionRate"), saved.get("commissionRateDecimal"));
  }
  return "";
}

function checkIntent(snap, storeId, pointId, corteId) {
  if (snap.get("storeId") !== storeId || snap.get("pointId") !== pointId ||
      (corteId !== undefined && snap.get("corteId") !== corteId)) {
    throw new HttpsError("already-exists", "Esta intención corresponde a otro movimiento.");
  }
}

/** Annul an unpaid cut in an open month using its exact recorded allocations. */
export const annulPointCut = onCall(
  { region: "us-east1", maxInstances: 3, retry: false, memory: "256MiB", timeoutSeconds: 30, minInstances: 0 },
  async (req) => {
    const { storeId, pointId, corteId, intentId, motive } = req.data ?? {};
    if (typeof storeId !== "string" || !storeId) throw new HttpsError("invalid-argument", "Falta la tienda.");
    if (typeof pointId !== "string" || !pointId) throw new HttpsError("invalid-argument", "Falta el punto de venta.");
    if (typeof corteId !== "string" || !corteId) throw new HttpsError("invalid-argument", "Falta el corte.");
    if (typeof intentId !== "string" || !intentId) throw new HttpsError("invalid-argument", "Falta el identificador de intento.");
    if (typeof motive !== "string" || !motive.trim()) throw new HttpsError("invalid-argument", "La anulación necesita su motivo.");

    const db = getFirestore();
    const annulmentOpId = `anul_${intentId}`;
    const annulPayload = annulIntentPayload(corteId, motive);
    return db.runTransaction(async (tx) => {
      await requireOperator(tx, db, storeId, req.auth);
      // #524 QA (mayor): an authorized close fixed this month's money — its
      // cuts cannot be annulled; the recomposition would stop reconciling
      // with the close and its profit distribution.
      const sealed = await sealedPeriods(tx, db, storeId);
      const annulRef = db.collection("pointOperations").doc(annulmentOpId);
      const savedAnnul = await tx.get(annulRef);
      if (savedAnnul.exists) {
        checkIntent(savedAnnul, storeId, pointId, corteId);
        assertSamePayload(savedAnnul, annulPayload);
        return { registered: false, alreadyRegistered: true };
      }
      await readPoint(tx, db, storeId, pointId);

      const corteRef = db.collection("pointOperations").doc(corteId);
      const corteSnap = await tx.get(corteRef);
      if (!corteSnap.exists || corteSnap.get("kind") !== "corte" || corteSnap.get("storeId") !== storeId || corteSnap.get("pointId") !== pointId) {
        throw new HttpsError("not-found", "No se encontró el corte de este punto.");
      }
      if (corteSnap.get("status") === "cobrado") {
        throw new HttpsError("failed-precondition", "Un corte ya cobrado no se puede anular.");
      }
      if (corteSnap.get("status") === "anulado") {
        throw new HttpsError("failed-precondition", "Este corte ya está anulado.");
      }
      assertOpenPeriod(sealed, corteSnap.get("effectiveDate"), "anular un corte de un mes cerrado");
      const payment = await tx.get(db.collection("pointOperations").where("corteId", "==", corteId));
      if (payment.docs.some((doc) => doc.get("kind") === "cobro")) {
        throw new HttpsError("failed-precondition", "El corte ya tiene cobro registrado.");
      }
      const cut = corteSnap.data();
      const entryIds = [...new Set([...(cut.saleAllocations ?? []), ...(cut.writeOffAllocations ?? [])]
        .flatMap((group) => (group.allocations ?? []).map((allocation) => allocation.entryId)))];
      const entryDocs = entryIds.length ? await tx.getAll(...entryIds.map((id) => db.collection("pointEntries").doc(id))) : [];
      const entries = entryDocs.filter((doc) => doc.exists).map((doc) => ({ ...doc.data(), id: doc.id }));
      // The point's other movements: restoring this cut must leave the pieces
      // they hold covered by the entries (see heldByOtherMovements).
      const ops = await tx.get(db.collection("pointOperations").where("pointId", "==", pointId));
      const otherMovements = ops.docs
        .filter((doc) => doc.id !== corteId && doc.get("storeId") === storeId)
        .map((doc) => ({ ...doc.data(), id: doc.id }));
      const { restored: consumption } = readCutAllocations(cut, entries, storeId, pointId, otherMovements);

      const at = isoNow();
      const by = req.auth.uid;
      // #605 (H2): the restore is ONE transaction — per-entry updates plus
      // three fixed docs. Refuse in Spanish before staging any write
      // (creation caps keep this unreachable for new cortes; pre-cap data
      // still deserves a readable answer, never a mid-flight abort).
      if (consumption.size + ANNUL_FIXED_WRITES > MAX_TRANSACTION_WRITES) {
        throw new HttpsError("failed-precondition", "Este corte toca demasiadas entregas para anularlo en un solo paso; repórtalo para conciliarlo.");
      }
      for (const [entryId, quantity] of consumption) {
        tx.update(db.collection("pointEntries").doc(entryId), {
          consumedQty: FieldValue.increment(-quantity),
          updatedAt: at,
        });
      }
      tx.set(annulRef, {
        id: annulmentOpId,
        storeId,
        pointId,
        kind: "anulacion",
        intentionId: intentId,
        corteId,
        motive: motive.trim(),
        intentPayload: annulPayload,
        restoredAllocations: corteSnap.get("saleAllocations") ?? [],
        restoredWriteOffAllocations: corteSnap.get("writeOffAllocations") ?? [],
        confirmedBy: by,
        confirmedAt: at,
      });
      tx.update(corteRef, { status: "anulado", annulmentOperationId: annulRef.id, updatedAt: at });
      bumpPointCloseRevision(tx, db, storeId, cut.effectiveDate);
      return { registered: true };
    });
  }
);

/**
 * Where a cut stands in the point's sequence: its own confirmation time or,
 * for a replacement, the ORIGINAL's at the root of its `replacesCorteId`
 * chain. Resolved here from the operations the transaction already reads
 * instead of copying a field onto each replacement: nothing stored can drift
 * from the evidence, and replacements recorded before this rule keep their
 * place too. The chain's own ids come back so its steps never count as later
 * movements of one another.
 */
function cutChain(corteId, cut, operationsById) {
  const own = new Set([corteId]);
  let root = cut;
  while (typeof root.replacesCorteId === "string" && !own.has(root.replacesCorteId)) {
    const parent = operationsById.get(root.replacesCorteId);
    if (!parent) break;
    own.add(root.replacesCorteId);
    root = parent;
  }
  return { positionAt: root.confirmedAt ?? "", own };
}

/**
 * Correct a corte (#583): replace its capture in ONE atomic transaction —
 * the original turns «anulado» linked to its replacement, the entries go
 * back to exactly what the operator sees (restore + new plan applied as a
 * single net delta), and the motive + responsable ride on the correction
 * evidence. The effective date stays the ORIGINAL's, and so does its
 * commission unless the caller supplies a new one (#599: the historic rate
 * of a corte is editable — never the point's current suggestion); no other
 * monetary rule changes. Supports reducing an earlier cut while retaining its
 * lots. The cut must be unpaid and its month open. Idempotent per intentId.
 * data: { storeId, pointId, corteId, intentId, motive, observations?,
 *         commissionRate?, commissionRateDecimal?,
 *         lines: [{productId, variantId?, markedPriceCents, soldQty}],
 *         writeOffs: [{productId, variantId?, qty, reason}] }
 */
export const correctPointCut = onCall(
  { region: "us-east1", maxInstances: 3, retry: false, memory: "256MiB", timeoutSeconds: 30, minInstances: 0 },
  async (req) => {
    const { storeId, pointId, corteId, intentId, motive, observations } = req.data ?? {};
    const lines = Array.isArray(req.data?.lines) ? req.data.lines : [];
    const writeOffs = Array.isArray(req.data?.writeOffs) ? req.data.writeOffs : [];
    if (typeof storeId !== "string" || !storeId) throw new HttpsError("invalid-argument", "Falta la tienda.");
    if (typeof pointId !== "string" || !pointId) throw new HttpsError("invalid-argument", "Falta el punto de venta.");
    if (typeof corteId !== "string" || !corteId) throw new HttpsError("invalid-argument", "Falta el corte.");
    if (typeof intentId !== "string" || !intentId) throw new HttpsError("invalid-argument", "Falta el identificador de intento.");
    if (typeof motive !== "string" || !motive.trim()) throw new HttpsError("invalid-argument", "La corrección necesita su motivo.");
    if (observations !== undefined && (typeof observations !== "string" || observations.length > 500)) {
      throw new HttpsError("invalid-argument", "Las observaciones admiten hasta 500 caracteres.");
    }
    if (req.data?.commissionRate === null) {
      throw new HttpsError("invalid-argument", "La comisión debe omitirse para conservar la tasa histórica o enviarse como número válido.");
    }
    if (lines.length === 0 && writeOffs.length === 0) {
      throw new HttpsError("invalid-argument", "El corte no tiene ventas ni bajas.");
    }
    validateLines(lines, writeOffs);

    const db = getFirestore();
    const corrOpId = `corr_${intentId}`;
    const newCorteId = `corte_corr_${intentId}`;
    const corrPayload = correctionIntentPayload(corteId, lines, writeOffs, motive, observations, req.data.commissionRate, req.data.commissionRateDecimal);
    return db.runTransaction(async (tx) => {
      await requireOperator(tx, db, storeId, req.auth);
      // Idempotency first: this exact intent already landed → nothing to do.
      const corrRef = db.collection("pointOperations").doc(corrOpId);
      const savedCorr = await tx.get(corrRef);
      if (savedCorr.exists) {
        checkIntent(savedCorr, storeId, pointId, corteId);
        let savedReplacement;
        if (savedCorr.get("intentPayload") === undefined) {
          const replacementId = savedCorr.get("newCorteId");
          if (typeof replacementId === "string" && replacementId) {
            savedReplacement = await tx.get(db.collection("pointOperations").doc(replacementId));
          }
        }
        assertSamePayload(savedCorr, corrPayload, savedReplacement);
        return { corrected: false, alreadyApplied: true, corteId: savedCorr.get("newCorteId") };
      }
      await readPoint(tx, db, storeId, pointId);

      const corteRef = db.collection("pointOperations").doc(corteId);
      const corteSnap = await tx.get(corteRef);
      if (!corteSnap.exists || corteSnap.get("kind") !== "corte" || corteSnap.get("storeId") !== storeId || corteSnap.get("pointId") !== pointId) {
        throw new HttpsError("not-found", "No se encontró el corte de este punto.");
      }
      if (corteSnap.get("status") === "cobrado") {
        throw new HttpsError("failed-precondition", "Un corte ya cobrado no se puede corregir.");
      }
      if (corteSnap.get("status") === "anulado") {
        throw new HttpsError("failed-precondition", "Este corte ya está anulado.");
      }
      // The replacement keeps the original's month; an authorized close on
      // that month keeps both sides out of reach (cierre cut parity).
      const sealed = await sealedPeriods(tx, db, storeId);
      assertOpenPeriod(sealed, corteSnap.get("effectiveDate"), "corregir un corte de un mes cerrado");
      const suppliedRate = req.data.commissionRate;
      const commissionRate = suppliedRate ?? corteSnap.get("commissionRate");
      const commissionRateDecimal = suppliedRate === undefined
        ? corteSnap.get("commissionRateDecimal")
        : req.data.commissionRateDecimal;
      const effectiveRate = requireCutCommission(commissionRate, commissionRateDecimal);

      const cut = corteSnap.data();
      const ops = await tx.get(db.collection("pointOperations").where("pointId", "==", pointId));
      const others = ops.docs.filter((doc) => doc.id !== corteId && doc.get("storeId") === storeId);
      if (others.some((doc) => doc.get("kind") === "cobro" && doc.get("corteId") === corteId)) {
        throw new HttpsError("failed-precondition", "El corte ya tiene cobro registrado.");
      }
      const otherMovements = others.map((doc) => ({ ...doc.data(), id: doc.id }));

      const entriesSnap = await tx.get(db.collection("pointEntries").where("pointId", "==", pointId));
      const entries = entriesSnap.docs
        .filter((doc) => doc.get("storeId") === storeId)
        .map((doc) => ({ ...doc.data(), id: doc.id }));
      await validateCutProducts(tx, db, storeId, lines, writeOffs);
      const { restored, sale, losses } = readCutAllocations(cut, entries, storeId, pointId, otherMovements);
      const retainedSales = retainAllocations(cut.lines, sale, lines, cutSaleKey, (line) => line.soldQty);
      const retainedWriteOffs = retainAllocations(cut.writeOffs, losses, writeOffs, cutLossKey, (line) => line.qty);
      const adjusted = entries.map((entry) => ({
        ...entry,
        consumedQty: entry.consumedQty - (restored.get(entry.id) ?? 0),
      }));

      const extraSaleIndexes = retainedSales.additional.map(({ lineIndex }) => lineIndex);
      const extraWriteOffIndexes = retainedWriteOffs.additional.map(({ lineIndex }) => lineIndex);
      const extraLines = retainedSales.additional.map(({ lineIndex, quantity }) => ({ ...lines[lineIndex], soldQty: quantity }));
      const extraWriteOffs = retainedWriteOffs.additional.map(({ lineIndex, quantity }) => ({ ...writeOffs[lineIndex], qty: quantity }));
      const retainedByEntry = new Map();
      for (const group of [...retainedSales.retained, ...retainedWriteOffs.retained]) {
        for (const allocation of group.allocations) {
          retainedByEntry.set(allocation.entryId, (retainedByEntry.get(allocation.entryId) ?? 0) + allocation.quantity);
        }
      }
      const availableForAdditional = adjusted.map((entry) => ({
        ...entry,
        consumedQty: entry.consumedQty + (retainedByEntry.get(entry.id) ?? 0),
      }));
      // The original quantities keep their exact recorded entry references.
      // Only the increase is allocated from stock currently available after
      // releasing this cut; subsequent operations remain consumed in `adjusted`.
      const extraPlan = planCortePort(availableForAdditional, extraLines, extraWriteOffs, effectiveRate, cut.effectiveDate);
      const plan = summarizeCutAllocations(
        entries,
        lines,
        combineAllocations(retainedSales.retained, extraPlan.saleAllocations, extraSaleIndexes),
        combineAllocations(retainedWriteOffs.retained, extraPlan.writeOffAllocations, extraWriteOffIndexes),
        effectiveRate,
        extraPlan.totals.remainingUnits,
        extraPlan.errors,
      );
      if (plan.errors.length > 0) {
        throw new HttpsError("failed-precondition", plan.errors.join(" "));
      }

      const at = isoNow();
      const by = req.auth.uid;
      // Net consumption delta per entry: new plan minus restore — one write.
      const delta = new Map();
      for (const [entryId, quantity] of restored) delta.set(entryId, (delta.get(entryId) ?? 0) - quantity);
      for (const group of [...plan.saleAllocations, ...plan.writeOffAllocations]) {
        for (const allocation of group.allocations) {
          delta.set(allocation.entryId, (delta.get(allocation.entryId) ?? 0) + allocation.quantity);
        }
      }
      // #605 (H2): the whole correction is ONE transaction — per-entry net
      // delta plus four fixed docs. Refuse in Spanish before staging any
      // write; the engine's own abort would leave the operator blind.
      if (delta.size + CORRECTION_FIXED_WRITES > MAX_TRANSACTION_WRITES) {
        throw new HttpsError("failed-precondition", "Esta corrección toca demasiadas entregas distintas para un solo paso; reduce las piezas de esta corrección.");
      }
      for (const [entryId, quantity] of delta) {
        if (quantity === 0) continue;
        tx.update(db.collection("pointEntries").doc(entryId), {
          consumedQty: FieldValue.increment(quantity),
          updatedAt: at,
        });
      }
      // The replacement is a NORMAL corte (cobros treat it as such) linked to
      // its original; the correction op carries motive + restore evidence.
      const totals = plan.totals;
      tx.set(db.collection("pointOperations").doc(newCorteId), {
        id: newCorteId,
        storeId,
        pointId,
        kind: "corte",
        intentionId: intentId,
        replacesCorteId: corteId,
        effectiveDate: corteSnap.get("effectiveDate"),
        commissionRate,
        ...(commissionRateDecimal === undefined ? {} : { commissionRateDecimal }),
        ...(typeof observations === "string" && observations.trim() ? { observations: observations.trim() } : {}),
        lines,
        writeOffs,
        saleAllocations: plan.saleAllocations,
        writeOffAllocations: plan.writeOffAllocations,
        totals,
        status: totals.netCents === 0 ? "sin_cobro" : "pendiente_de_cobro",
        confirmedBy: by,
        confirmedAt: at,
      });
      tx.set(corrRef, {
        id: corrOpId,
        storeId,
        pointId,
        kind: "correccion",
        intentionId: intentId,
        corteId,
        newCorteId,
        motive: motive.trim(),
        ...(typeof observations === "string" && observations.trim() ? { observations: observations.trim() } : {}),
        ...(req.data.commissionRate === undefined ? {} : {
          commissionRate: req.data.commissionRate,
          ...(req.data.commissionRateDecimal === undefined ? {} : { commissionRateDecimal: req.data.commissionRateDecimal }),
        }),
        intentPayload: corrPayload,
        restoredAllocations: corteSnap.get("saleAllocations") ?? [],
        restoredWriteOffAllocations: corteSnap.get("writeOffAllocations") ?? [],
        confirmedBy: by,
        confirmedAt: at,
      });
      tx.update(corteRef, { status: "anulado", replacedByCorteId: newCorteId, annulmentOperationId: corrOpId, updatedAt: at });
      bumpPointCloseRevision(tx, db, storeId, cut.effectiveDate);
      return { corrected: true, corteId: newCorteId, totals };
    });
  }
);
