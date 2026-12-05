// #524 manual stock movements: TRUSTED callables that move pieces between
// the warehouse and a point of sale. Firestore rules deny every client write
// to pointEntries/pointOperations, and product stock itself only moves here
// with membership + availability re-checked inside ONE transaction. The
// catalog's public availability republication is the CLIENT wrapper's
// follow-up (best-effort, retryable alone) — never a second money path.
import { onCall, HttpsError } from "firebase-functions/v2/https";
import { getFirestore, FieldValue } from "firebase-admin/firestore";
import { stockTooLarge, withdrawTooLarge } from "./firestoreBudget.mjs";
import { markPointOperationIntentRefused } from "./pointOperationIntents.mjs";

// Mirrors firestore.rules isAllowlistedSuperAdmin (see applyCredit.mjs).
const PLATFORM_ADMIN_EMAILS = new Set([
  "admin@store.os",
  "imalvaroglez@gmail.com",
]);

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const NO_WRITE_CODES = new Set(["failed-precondition", "invalid-argument", "permission-denied", "not-found", "unauthenticated", "aborted"]);

async function requireOperator(tx, db, storeId, auth) {
  const uid = auth?.uid;
  if (!uid) throw new HttpsError("unauthenticated", "Inicia sesión.");
  const email = String(auth?.token?.email ?? "").toLowerCase();
  // #610: a platform email only counts when the token proves it VERIFIED —
  // the same condition firestore.rules demands from super_admin. An
  // unverified account claiming the address falls through to membership.
  if (PLATFORM_ADMIN_EMAILS.has(email) && auth?.token?.email_verified === true) return;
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

function withdrawIntentPayload(lines, expectedAllocations) {
  return JSON.stringify({
    lines: lines.map((line) => [line.productId, line.variantId ?? "", line.qty]),
    expectedAllocations: expectedAllocations.map(({ entryId, quantity }) => [entryId, quantity]),
  });
}

function savedWithdrawIntentPayload(saved) {
  return saved.get("intentPayload") ?? withdrawIntentPayload(
    saved.get("lines") ?? [], saved.get("entryAllocations") ?? [],
  );
}

/** The sellable shelf this line draws from: the variant's own or the
 * product-level quantity, mirroring how order reservations decrement. */
function shelfOf(productData, variantId) {
  const variants = Array.isArray(productData.variants) ? productData.variants : [];
  if (variants.length > 0) {
    const variant = variants.find((v) => v?.id === variantId);
    if (!variant) throw new HttpsError("failed-precondition", "La línea no indica un color existente del diseño.");
    return {
      kind: "variant",
      variant,
      available: typeof variant.quantityOnHand === "number" ? variant.quantityOnHand : 0,
      unitCost: typeof variant.cost === "number" ? variant.cost : undefined,
    };
  }
  if (variantId) {
    throw new HttpsError("failed-precondition", "El producto no tiene colores; la línea no debe llevar uno.");
  }
  return {
    kind: "product",
    available: typeof productData.quantityOnHand === "number" ? productData.quantityOnHand : 0,
    unitCost: typeof productData.cost === "number" ? productData.cost : undefined,
  };
}

/**
 * Surtir: move AVAILABLE warehouse pieces to the point (#524). Each line
 * carries the operator-confirmed label price (the pilot proposes Regular)
 * and the known unit cost travels as evidence (absent = pending valuation).
 * data: { storeId, pointId, intentId, physicalDate,
 *         lines: [{productId, variantId?, qty, markedPriceCents, unitCostCents?}] }
 */
export const stockPointFromWarehouse = onCall(
  { region: "us-east1", maxInstances: 3, retry: false, memory: "256MiB", timeoutSeconds: 30, minInstances: 0 },
  async (req) => {
    const { storeId, pointId, intentId, physicalDate } = req.data ?? {};
    const lines = Array.isArray(req.data?.lines) ? req.data.lines : [];
    if (typeof storeId !== "string" || !storeId) throw new HttpsError("invalid-argument", "Falta la tienda.");
    if (typeof pointId !== "string" || !pointId) throw new HttpsError("invalid-argument", "Falta el punto de venta.");
    if (typeof intentId !== "string" || !intentId) throw new HttpsError("invalid-argument", "Falta el identificador de intento.");
    if (!isRealDate(physicalDate)) throw new HttpsError("invalid-argument", "La fecha física no es una fecha real.");
    if (lines.length === 0) throw new HttpsError("invalid-argument", "El surtido no tiene piezas.");
    for (const line of lines) {
      if (typeof line?.productId !== "string" || !line.productId) {
        throw new HttpsError("invalid-argument", "Cada línea necesita su producto.");
      }
      if (!Number.isSafeInteger(line.qty) || line.qty <= 0) {
        throw new HttpsError("invalid-argument", "Cada línea necesita una cantidad mayor a cero.");
      }
      if (!Number.isSafeInteger(line.markedPriceCents) || line.markedPriceCents <= 0) {
        throw new HttpsError("invalid-argument", "Cada línea necesita el precio de etiqueta confirmado.");
      }
      if (line.unitCostCents !== undefined && (!Number.isSafeInteger(line.unitCostCents) || line.unitCostCents < 0)) {
        throw new HttpsError("invalid-argument", "El costo unitario no es válido.");
      }
    }
    const db = getFirestore();
    const opId = `surt_${intentId}`;
    // #617: the idempotent answer must match store, point AND payload — a
    // repeated intent with a different load is refused, never blessed.
    const stockPayload = JSON.stringify({
      physicalDate,
      lines: lines.map((line) => [line.productId, line.variantId ?? "", line.qty, line.markedPriceCents, line.unitCostCents ?? null]),
    });
    return db.runTransaction(async (tx) => {
      await requireOperator(tx, db, storeId, req.auth);
      const opRef = db.collection("pointOperations").doc(opId);
      const saved = await tx.get(opRef);
      if (saved.exists) {
        if (saved.get("storeId") !== storeId || saved.get("pointId") !== pointId) {
          throw new HttpsError("already-exists", "Esta intención corresponde a otro movimiento.");
        }
        const stored = saved.get("intentPayload") ?? JSON.stringify({
          physicalDate: saved.get("physicalDate"),
          lines: (saved.get("lines") ?? []).map((line) => [line.productId, line.variantId ?? "", line.qty, line.markedPriceCents, line.unitCostCents ?? null]),
        });
        if (stored !== stockPayload) {
          throw new HttpsError("already-exists", "Esta intención corresponde a otro movimiento.");
        }
        return { stocked: false, alreadyStocked: true, entryCount: saved.get("entryCount"), units: saved.get("units") };
      }
      await readPoint(tx, db, storeId, pointId);

      const at = isoNow();
      const by = req.auth.uid;
      let units = 0;
      let index = 0;
      // READ PHASE — every product doc before any write (Firestore tx rule).
      const productSnaps = new Map();
      for (const line of lines) {
        if (productSnaps.has(line.productId)) continue;
        const snap = await tx.get(db.collection("products").doc(line.productId));
        if (!snap.exists || (snap.get("storeId") ?? "") !== storeId) {
          throw new HttpsError("failed-precondition", "El producto de una línea ya no existe en el catálogo.");
        }
        productSnaps.set(line.productId, snap);
      }
      // WRITE PHASE. #524 QA dictamen (crítico): ACCUMULATE every line per
      // stock dimension BEFORE writing — each line used to rebuild the
      // variants array from the ORIGINAL snapshot, so the second line of the
      // same design erased the first's discount (silent +N drift), and
      // duplicate lines of the same dimension passed the per-line guard and
      // could drive the shelf negative.
      const surTotals = new Map(); // productId → { plain, byVariant: Map }
      for (const line of lines) {
        const total = surTotals.get(line.productId) ?? { plain: 0, byVariant: new Map() };
        if (line.variantId) total.byVariant.set(line.variantId, (total.byVariant.get(line.variantId) ?? 0) + line.qty);
        else total.plain += line.qty;
        surTotals.set(line.productId, total);
      }
      if (stockTooLarge(surTotals.size, lines.length)) {
        throw new HttpsError(
          "invalid-argument",
          "Este surtido toca demasiados productos y entregas para una sola operación. Hazlo en partes más pequeñas."
        );
      }
      for (const [productId, total] of surTotals) {
        const snap = productSnaps.get(productId);
        if (total.plain > 0) {
          const available = shelfOf(snap.data(), undefined).available;
          if (available < total.plain) {
            throw new HttpsError(
              "failed-precondition",
              `No hay suficientes piezas en el almacén para surtir ${total.plain}: hay ${Math.max(0, available)}.`
            );
          }
        }
        for (const [variantId, qty] of total.byVariant) {
          const available = shelfOf(snap.data(), variantId).available;
          if (available < qty) {
            throw new HttpsError(
              "failed-precondition",
              `No hay suficientes piezas en el almacén para surtir ${qty}: hay ${Math.max(0, available)}.`
            );
          }
        }
        // ONE write per product doc with the accumulated deltas.
        const patch = { updatedAt: at };
        if (total.byVariant.size > 0) {
          patch.variants = snap.data().variants.map((v) =>
            total.byVariant.has(v.id)
              ? { ...v, quantityOnHand: (typeof v.quantityOnHand === "number" ? v.quantityOnHand : 0) - total.byVariant.get(v.id), updatedAt: at }
              : v
          );
        } else {
          patch.quantityOnHand = FieldValue.increment(-total.plain);
        }
        tx.update(snap.ref, patch);
      }
      for (const line of lines) {
        const snap = productSnaps.get(line.productId);
        const shelf = shelfOf(snap.data(), line.variantId);
        // Point entry: physical date, confirmed label price, known cost.
        tx.set(db.collection("pointEntries").doc(`pe_${intentId}_${index}`), {
          id: `pe_${intentId}_${index}`,
          storeId,
          pointId,
          productId: line.productId,
          ...(line.variantId ? { variantId: line.variantId } : {}),
          productName: snap.get("name") ?? "",
          ...(Array.isArray(snap.get("variants")) && line.variantId
            ? { variantColor: (snap.get("variants").find((v) => v?.id === line.variantId)?.color ?? "") }
            : {}),
          entryDate: physicalDate,
          quantity: line.qty,
          consumedQty: 0,
          markedPriceCents: line.markedPriceCents,
          // Cost evidence: the operator's figure wins; otherwise the
          // catalog's own (variant or product) cost; absent = pending.
          ...(line.unitCostCents !== undefined
            ? { unitCostCents: line.unitCostCents }
            : shelf.unitCost !== undefined
              ? { unitCostCents: Math.round(shelf.unitCost * 100) }
              : {}),
          originOperationId: opId,
          createdAt: at,
          updatedAt: at,
        });
        units += line.qty;
        index += 1;
      }
      tx.set(opRef, {
        id: opId,
        storeId,
        pointId,
        kind: "surtido",
        intentionId: intentId,
        physicalDate,
        lines,
        intentPayload: stockPayload,
        entryCount: lines.length,
        units,
        confirmedBy: by,
        confirmedAt: at,
      });
      return { stocked: true, entryCount: lines.length, units };
    });
  }
);

/**
 * Retirar: return sellable pieces from the point to their EXACT variant in
 * the warehouse (#524). Consumption is FIFO over the point's entries (the
 * allocations ride on the evidence); the warehouse shelf gets the pieces
 * back without touching its running cost average (the entry's cost evidence
 * stays in the operation).
 * data: { storeId, pointId, intentId,
 *         lines: [{productId, variantId?, qty}] }
 */
export const withdrawFromPoint = onCall(
  { region: "us-east1", maxInstances: 3, retry: false, memory: "256MiB", timeoutSeconds: 30, minInstances: 0 },
  async (req) => {
    const { storeId, pointId, intentId, expectedAllocations } = req.data ?? {};
    const lines = Array.isArray(req.data?.lines) ? req.data.lines : [];
    if (typeof storeId !== "string" || !storeId) throw new HttpsError("invalid-argument", "Falta la tienda.");
    if (typeof pointId !== "string" || !pointId) throw new HttpsError("invalid-argument", "Falta el punto de venta.");
    if (typeof intentId !== "string" || !intentId) throw new HttpsError("invalid-argument", "Falta el identificador de intento.");
    if (lines.length === 0) throw new HttpsError("invalid-argument", "El retiro no tiene piezas.");
    for (const line of lines) {
      if (typeof line?.productId !== "string" || !line.productId) {
        throw new HttpsError("invalid-argument", "Cada línea necesita su producto.");
      }
      if (!Number.isSafeInteger(line.qty) || line.qty <= 0) {
        throw new HttpsError("invalid-argument", "Cada línea necesita una cantidad mayor a cero.");
      }
    }
    if (!Array.isArray(expectedAllocations) || expectedAllocations.some((allocation) =>
      typeof allocation?.entryId !== "string" || !Number.isSafeInteger(allocation.quantity) || allocation.quantity <= 0)) {
      throw new HttpsError("invalid-argument", "Revisa las piezas seleccionadas.");
    }
    if (new Set(expectedAllocations.map((allocation) => allocation.entryId)).size !== expectedAllocations.length) {
      throw new HttpsError("invalid-argument", "Cada entrega seleccionada debe aparecer una sola vez.");
    }
    const intentPayload = withdrawIntentPayload(lines, expectedAllocations);

    const db = getFirestore();
    // #617 r2 (revisión): the idempotent retry must prove the SAME store,
    // point AND load — finding `reti_${intentId}` alone blessed a different
    // quantity as «already withdrawn» (repro: 1 pieza, reintento con qty 2).
    const withdrawPayload = JSON.stringify({
      lines: lines.map((line) => [line.productId, line.variantId ?? "", line.qty]),
    });

    const opId = `reti_${intentId}`;
    try {
      return await db.runTransaction(async (tx) => {
      await requireOperator(tx, db, storeId, req.auth);
      const opRef = db.collection("pointOperations").doc(opId);
      const saved = await tx.get(opRef);
      if (saved.exists) {
        if (saved.get("storeId") !== storeId || saved.get("pointId") !== pointId) {
          throw new HttpsError("already-exists", "Esta intención corresponde a otro movimiento.");
        }
        if (savedWithdrawIntentPayload(saved) !== intentPayload) {
          return {
            withdrawn: false,
            alreadyWithdrawn: false,
            intentMismatch: true,
            existingOperation: { id: opId, units: saved.get("units") },
          };
        }
        return { withdrawn: false, alreadyWithdrawn: true, units: saved.get("units") };
      }
      await readPoint(tx, db, storeId, pointId);

      // Fresh entries; FIFO allocation per dimension (any price — a return
      // is not a sale).
      const entriesSnap = await tx.get(db.collection("pointEntries").where("pointId", "==", pointId));
      const entries = entriesSnap.docs
        .filter((docSnap) => docSnap.get("storeId") === storeId)
        .map((docSnap) => ({ ...docSnap.data(), id: docSnap.id, ref: docSnap.ref }));
      const fifoSorted = entries
        .filter((entry) => entry.productId)
        .sort((a, b) =>
          [a.entryDate, a.createdAt ?? "", a.id].join("|").localeCompare([b.entryDate, b.createdAt ?? "", b.id].join("|"))
        );
      const state = new Map(entries.map((entry) => [entry.id, Math.max(0, (entry.quantity ?? 0) - (entry.consumedQty ?? 0))]));
      function consume(productId, variantId, qty) {
        const allocations = [];
        let need = qty;
        for (const entry of fifoSorted) {
          if (need <= 0) break;
          if (entry.productId !== productId || (entry.variantId ?? "") !== (variantId ?? "")) continue;
          const left = state.get(entry.id) ?? 0;
          if (left <= 0) continue;
          const take = Math.min(left, need);
          state.set(entry.id, left - take);
          allocations.push({ entryId: entry.id, quantity: take });
          need -= take;
        }
        return { allocations, short: need };
      }

      const at = isoNow();
      const by = req.auth.uid;
      const consumption = new Map();
      const restores = new Map();
      let units = 0;
      // READ PHASE — allocation math is local; products load before writes.
      const productSnaps = new Map();
      for (const line of lines) {
        if (productSnaps.has(line.productId)) continue;
        const snap = await tx.get(db.collection("products").doc(line.productId));
        if (!snap.exists || (snap.get("storeId") ?? "") !== storeId) {
          throw new HttpsError("failed-precondition", "El producto de una línea ya no existe en el catálogo.");
        }
        productSnaps.set(line.productId, snap);
      }
      // WRITE PHASE.
      for (const line of lines) {
        const { allocations, short } = consume(line.productId, line.variantId, line.qty);
        if (short > 0) {
          throw new HttpsError(
            "failed-precondition",
            `No hay suficientes piezas en el punto para retirar ${line.qty}: faltan ${short}.`
          );
        }
        for (const allocation of allocations) {
          consumption.set(allocation.entryId, (consumption.get(allocation.entryId) ?? 0) + allocation.quantity);
        }
        const snap = productSnaps.get(line.productId);
        const variants = Array.isArray(snap.get("variants")) ? snap.get("variants") : [];
        if (variants.length > 0 && !variants.some((v) => v?.id === line.variantId)) {
          throw new HttpsError("failed-precondition", "La línea no indica un color existente del diseño.");
        }
        // #524 QA r2 (mayor): a variant entry whose design NO LONGER sells per
        // color cannot return to the shelf automatically — restoring to the
        // design level would move pieces across dimensions silently (the
        // accumulator regression even dropped them: increment(0)). Fail closed
        // with the incompatibility named; the whole transaction aborts.
        if (variants.length === 0 && line.variantId) {
          const name = snap.get("name") ?? "Una pieza";
          throw new HttpsError(
            "failed-precondition",
            `${name} dejó de venderse por color y la entrada del punto es de una variante. Aclara la ficha (reactiva el color o ajusta la existencia) antes de reingresar estas piezas.`
          );
        }
        // #524 QA (crítico): ACCUMULATE the warehouse restores per dimension —
        // the per-line variants rebuild used the ORIGINAL snapshot and the
        // second line of the same design erased the first's restore.
        const restoreKey = `${line.productId}:${line.variantId ?? ""}`;
        restores.set(restoreKey, (restores.get(restoreKey) ?? 0) + line.qty);
        units += line.qty;
      }
      // #598: the preview travels as the allocations the operator reviewed.
      // Same entries as the FIFO computed (no repeated or missing one: the
      // distinct ids must cover the whole consumption), each with the
      // quantity the operator reviewed.
      if (new Set(expectedAllocations.map((allocation) => allocation.entryId)).size !== consumption.size ||
        expectedAllocations.some((allocation) => consumption.get(allocation.entryId) !== allocation.quantity)) {
        throw new HttpsError("failed-precondition", "Cambiaron las entradas del retiro. Vuelve a la selección y revisa las piezas.");
      }
      // #605 (H2): the whole retiro is ONE transaction — one write per
      // distinct product doc, one per consumed entry, the operation doc.
      // Firestore aborts anything past MAX_TRANSACTION_WRITES; refuse here,
      // in Spanish, before a single write is staged.
      if (withdrawTooLarge(new Set([...restores.keys()].map((key) => key.split(":")[0])).size, consumption.size)) {
        throw new HttpsError(
          "invalid-argument",
          "Este retiro toca demasiadas entregas y productos distintos para una sola operación. Retíralo en partes más pequeñas."
        );
      }
      const restoredDocs = new Set();
      for (const [restoreKey] of restores) {
        const [productId, variantId] = restoreKey.split(":");
        if (restoredDocs.has(productId)) continue; // one write per doc below
        restoredDocs.add(productId);
        const snap = productSnaps.get(productId);
        const variants = Array.isArray(snap.get("variants")) ? snap.get("variants") : [];
        const patch = { updatedAt: at };
        if (variants.length > 0) {
          patch.variants = variants.map((v) =>
            restores.has(`${productId}:${v.id}`)
              ? { ...v, quantityOnHand: (typeof v.quantityOnHand === "number" ? v.quantityOnHand : 0) + restores.get(`${productId}:${v.id}`), updatedAt: at }
              : v
          );
        } else {
          patch.quantityOnHand = FieldValue.increment(restores.get(`${productId}:`) ?? 0);
        }
        tx.update(snap.ref, patch);
      }
      for (const [entryId, quantity] of consumption) {
        const entry = entries.find((candidate) => candidate.id === entryId);
        tx.update(entry.ref, { consumedQty: FieldValue.increment(quantity), updatedAt: at });
      }
      tx.set(opRef, {
        id: opId,
        storeId,
        pointId,
        kind: "retiro",
        intentionId: intentId,
        lines,
        intentPayload,
        entryAllocations: [...consumption.entries()].map(([entryId, quantity]) => ({ entryId, quantity })),
        units,
        confirmedBy: by,
        confirmedAt: at,
      });
        return { withdrawn: true, units };
      });
    } catch (error) {
      if (NO_WRITE_CODES.has(error?.code)) {
        await markPointOperationIntentRefused({ uid: req.auth?.uid, storeId, pointId, kind: "withdraw", intentId });
      }
      throw error;
    }
  }
);
