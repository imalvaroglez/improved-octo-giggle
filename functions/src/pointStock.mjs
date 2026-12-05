// #524 manual stock movements: TRUSTED callables that move pieces between
// the warehouse and a point of sale. Firestore rules deny every client write
// to pointEntries/pointOperations, and product stock itself only moves here
// with membership + availability re-checked inside ONE transaction. The
// catalog's public availability republication is the CLIENT wrapper's
// follow-up (best-effort, retryable alone) — never a second money path.
// #461: the stock dimension is product + color + talla. When a color sells
// by size, its shelf lives in sizes[].quantityOnHand — a move touches ONLY
// the exact combination, and a missing/deleted talla fails closed BEFORE any
// piece moves, naming what to review. A color-level line on a sized color
// addresses that color's «sin talla» shelf (never the per-talla sum).
import { onCall, HttpsError } from "firebase-functions/v2/https";
import { getFirestore, FieldValue } from "firebase-admin/firestore";

// Mirrors firestore.rules isAllowlistedSuperAdmin (see applyCredit.mjs).
const PLATFORM_ADMIN_EMAILS = new Set([
  "admin@store.os",
  "imalvaroglez@gmail.com",
]);

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

async function requireOperator(db, storeId, auth) {
  const uid = auth?.uid;
  if (!uid) throw new HttpsError("unauthenticated", "Inicia sesión.");
  const email = String(auth?.token?.email ?? "").toLowerCase();
  // #610: a platform email only counts when the token proves it VERIFIED —
  // the same condition firestore.rules demands from super_admin. An
  // unverified account claiming the address falls through to membership.
  if (PLATFORM_ADMIN_EMAILS.has(email) && auth?.token?.email_verified === true) return;
  const snap = await db.collection("adminStores").doc(storeId).get();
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

/** The sellable shelf this line draws from: the EXACT combination when the
 * line carries a talla, the color's own shelf otherwise (its «sin talla»
 * pieces when the color sells by size), or the product-level quantity —
 * mirroring how order reservations decrement (#461). */
function shelfOf(productData, variantId, sizeId) {
  const variants = Array.isArray(productData.variants) ? productData.variants : [];
  if (variants.length > 0) {
    const variant = variants.find((v) => v?.id === variantId);
    if (!variant) throw new HttpsError("failed-precondition", "La línea no indica un color existente del diseño.");
    const sizes = Array.isArray(variant.sizes) ? variant.sizes : [];
    if (sizeId) {
      const size = sizes.find((s) => s?.id === sizeId);
      if (!size) {
        throw new HttpsError(
          "failed-precondition",
          `La línea pide una talla que ya no existe en el color ${variant.color ?? ""}; revisa la ficha del diseño antes de mover piezas.`
        );
      }
      return {
        kind: "size",
        variant,
        size,
        available: typeof size.quantityOnHand === "number" ? size.quantityOnHand : 0,
        unitCost: typeof size.cost === "number" ? size.cost : typeof variant.cost === "number" ? variant.cost : undefined,
      };
    }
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
  if (sizeId) {
    throw new HttpsError("failed-precondition", "La línea pide una talla, pero el producto no se vende por color ni talla.");
  }
  return {
    kind: "product",
    available: typeof productData.quantityOnHand === "number" ? productData.quantityOnHand : 0,
    unitCost: typeof productData.cost === "number" ? productData.cost : undefined,
  };
}

const dimensionKey = (variantId, sizeId) => `${variantId ?? ""}|${sizeId ?? ""}`;

/**
 * Surtir: move AVAILABLE warehouse pieces to the point (#524). Each line
 * carries the operator-confirmed label price (the pilot proposes Regular)
 * and the known unit cost travels as evidence (absent = pending valuation).
 * #461: lines may address an exact color×talla combination; the point entry
 * keeps its identity (ids + snapshots) so sales, write-offs and withdrawals
 * only ever touch that combination.
 * data: { storeId, pointId, intentId, physicalDate,
 *         lines: [{productId, variantId?, variantSizeId?, qty, markedPriceCents, unitCostCents?}] }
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
      if (line.variantId !== undefined && typeof line.variantId !== "string") {
        throw new HttpsError("invalid-argument", "El color de la línea no es válido.");
      }
      if (line.variantSizeId !== undefined && typeof line.variantSizeId !== "string") {
        throw new HttpsError("invalid-argument", "La talla de la línea no es válida.");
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
    await requireOperator(db, storeId, req.auth);

    const opId = `surt_${intentId}`;
    // #617: the idempotent answer must match store, point AND payload — a
    // repeated intent with a different load is refused, never blessed.
    const stockPayload = JSON.stringify({
      physicalDate,
      lines: lines.map((line) => [line.productId, line.variantId ?? "", line.qty, line.markedPriceCents, line.unitCostCents ?? null, ...(line.variantSizeId ? [line.variantSizeId] : [])]),
    });
    return db.runTransaction(async (tx) => {
      const opRef = db.collection("pointOperations").doc(opId);
      const saved = await tx.get(opRef);
      if (saved.exists) {
        if (saved.get("storeId") !== storeId || saved.get("pointId") !== pointId) {
          throw new HttpsError("already-exists", "Esta intención corresponde a otro movimiento.");
        }
        const stored = saved.get("intentPayload") ?? JSON.stringify({
          physicalDate: saved.get("physicalDate"),
          lines: (saved.get("lines") ?? []).map((line) => [line.productId, line.variantId ?? "", line.qty, line.markedPriceCents, line.unitCostCents ?? null, ...(line.variantSizeId ? [line.variantSizeId] : [])]),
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
      const surTotals = new Map(); // productId → { plain, byDimension: Map<`${variantId}|${sizeId}`, qty> }
      for (const line of lines) {
        const total = surTotals.get(line.productId) ?? { plain: 0, byDimension: new Map() };
        if (line.variantId) {
          const key = dimensionKey(line.variantId, line.variantSizeId);
          total.byDimension.set(key, (total.byDimension.get(key) ?? 0) + line.qty);
        } else {
          total.plain += line.qty;
        }
        surTotals.set(line.productId, total);
      }
      for (const [productId, total] of surTotals) {
        const snap = productSnaps.get(productId);
        if (total.plain > 0) {
          const available = shelfOf(snap.data(), undefined, undefined).available;
          if (available < total.plain) {
            throw new HttpsError(
              "failed-precondition",
              `No hay suficientes piezas en el almacén para surtir ${total.plain}: hay ${Math.max(0, available)}.`
            );
          }
        }
        for (const [key, qty] of total.byDimension) {
          const [variantId, sizeId] = key.split("|");
          const shelf = shelfOf(snap.data(), variantId || undefined, sizeId || undefined);
          if (shelf.available < qty) {
            const where =
              shelf.kind === "size"
                ? ` de la talla ${shelf.size?.size ?? sizeId} del color ${shelf.variant?.color ?? ""}`
                : "";
            throw new HttpsError(
              "failed-precondition",
              `No hay suficientes piezas en el almacén para surtir ${qty}${where}: hay ${Math.max(0, shelf.available)}.`
            );
          }
        }
        // ONE write per product doc with the accumulated deltas. #461: talla
        // deltas land on their own sizes[].quantityOnHand; the color's own
        // quantityOnHand is only written for «sin talla» lines (with sizes it
        // is the derived/unassigned shelf, never a second truth).
        const patch = { updatedAt: at };
        if (total.byDimension.size > 0) {
          patch.variants = snap.data().variants.map((v) => {
            const sizeDeltas = new Map();
            let looseDelta = 0;
            for (const [key, qty] of total.byDimension) {
              const [variantId, sizeId] = key.split("|");
              if (variantId !== v.id) continue;
              if (sizeId) sizeDeltas.set(sizeId, (sizeDeltas.get(sizeId) ?? 0) + qty);
              else looseDelta += qty;
            }
            if (sizeDeltas.size === 0 && looseDelta === 0) return v;
            const next = { ...v, updatedAt: at };
            if (sizeDeltas.size > 0) {
              next.sizes = (Array.isArray(v.sizes) ? v.sizes : []).map((s) =>
                sizeDeltas.has(s.id)
                  ? { ...s, quantityOnHand: (typeof s.quantityOnHand === "number" ? s.quantityOnHand : 0) - sizeDeltas.get(s.id), updatedAt: at }
                  : s
              );
            }
            if (looseDelta !== 0) {
              next.quantityOnHand = (typeof v.quantityOnHand === "number" ? v.quantityOnHand : 0) - looseDelta;
            }
            return next;
          });
        } else {
          patch.quantityOnHand = FieldValue.increment(-total.plain);
        }
        tx.update(snap.ref, patch);
      }
      for (const line of lines) {
        const snap = productSnaps.get(line.productId);
        const shelf = shelfOf(snap.data(), line.variantId, line.variantSizeId);
        // Point entry: physical date, confirmed label price, known cost — and
        // the EXACT combination identity (#461) so later consumption never
        // mixes tallas of one color.
        tx.set(db.collection("pointEntries").doc(`pe_${intentId}_${index}`), {
          id: `pe_${intentId}_${index}`,
          storeId,
          pointId,
          productId: line.productId,
          ...(line.variantId ? { variantId: line.variantId } : {}),
          ...(line.variantSizeId ? { variantSizeId: line.variantSizeId } : {}),
          productName: snap.get("name") ?? "",
          ...(shelf.kind !== "product" && shelf.variant
            ? { variantColor: shelf.variant.color ?? "" }
            : {}),
          ...(shelf.kind === "size"
            ? { variantSize: shelf.size.size ?? "", ...(shelf.size.sku ? { variantSizeSku: shelf.size.sku } : {}) }
            : {}),
          entryDate: physicalDate,
          quantity: line.qty,
          consumedQty: 0,
          markedPriceCents: line.markedPriceCents,
          // Cost evidence: the operator's figure wins; otherwise the
          // combination's/color's/design's own cost; absent = pending.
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
 * Retirar: return sellable pieces from the point to their EXACT combination
 * in the warehouse (#524). Consumption is FIFO over the point's entries (the
 * allocations ride on the evidence); the warehouse shelf gets the pieces
 * back without touching its running cost average (the entry's cost evidence
 * stays in the operation). #461: entries with a talla return to THAT talla;
 * a talla deleted from the ficha fails closed — the pieces stay at the point
 * until Fer restores the talla or handles the shelf by hand.
 * data: { storeId, pointId, intentId,
 *         lines: [{productId, variantId?, variantSizeId?, qty}] }
 */
export const withdrawFromPoint = onCall(
  { region: "us-east1", maxInstances: 3, retry: false, memory: "256MiB", timeoutSeconds: 30, minInstances: 0 },
  async (req) => {
    const { storeId, pointId, intentId } = req.data ?? {};
    const lines = Array.isArray(req.data?.lines) ? req.data.lines : [];
    if (typeof storeId !== "string" || !storeId) throw new HttpsError("invalid-argument", "Falta la tienda.");
    if (typeof pointId !== "string" || !pointId) throw new HttpsError("invalid-argument", "Falta el punto de venta.");
    if (typeof intentId !== "string" || !intentId) throw new HttpsError("invalid-argument", "Falta el identificador de intento.");
    if (lines.length === 0) throw new HttpsError("invalid-argument", "El retiro no tiene piezas.");
    for (const line of lines) {
      if (typeof line?.productId !== "string" || !line.productId) {
        throw new HttpsError("invalid-argument", "Cada línea necesita su producto.");
      }
      if (line.variantId !== undefined && typeof line.variantId !== "string") {
        throw new HttpsError("invalid-argument", "El color de la línea no es válido.");
      }
      if (line.variantSizeId !== undefined && typeof line.variantSizeId !== "string") {
        throw new HttpsError("invalid-argument", "La talla de la línea no es válida.");
      }
      if (!Number.isSafeInteger(line.qty) || line.qty <= 0) {
        throw new HttpsError("invalid-argument", "Cada línea necesita una cantidad mayor a cero.");
      }
    }

    const db = getFirestore();
    await requireOperator(db, storeId, req.auth);

    // #617 r2 (revisión): the idempotent retry must prove the SAME store,
    // point AND load — finding `reti_${intentId}` alone blessed a different
    // quantity as «already withdrawn» (repro: 1 pieza, reintento con qty 2).
    const withdrawPayload = JSON.stringify({
      lines: lines.map((line) => [line.productId, line.variantId ?? "", line.qty, ...(line.variantSizeId ? [line.variantSizeId] : [])]),
    });

    const opId = `reti_${intentId}`;
    return db.runTransaction(async (tx) => {
      const opRef = db.collection("pointOperations").doc(opId);
      const saved = await tx.get(opRef);
      if (saved.exists) {
        if (saved.get("storeId") !== storeId || saved.get("pointId") !== pointId) {
          throw new HttpsError("already-exists", "Esta intención corresponde a otro movimiento.");
        }
        // Ops written before intentPayload existed reconstruct it from their
        // own lines — same canonical form as the request above.
        const stored = saved.get("intentPayload") ?? JSON.stringify({
          lines: (saved.get("lines") ?? []).map((line) => [line.productId, line.variantId ?? "", line.qty, ...(line.variantSizeId ? [line.variantSizeId] : [])]),
        });
        if (stored !== withdrawPayload) {
          throw new HttpsError("already-exists", "Esta intención corresponde a otro movimiento.");
        }
        return { withdrawn: false, alreadyWithdrawn: true, units: saved.get("units") };
      }
      await readPoint(tx, db, storeId, pointId);

      // Fresh entries; FIFO allocation per dimension (any price — a return
      // is not a sale). #461: the dimension includes the talla, so entries
      // of sibling tallas (or «sin talla» pieces) never answer for a line.
      const entriesSnap = await tx.get(db.collection("pointEntries").where("pointId", "==", pointId));
      const entries = entriesSnap.docs.map((docSnap) => ({ ref: docSnap.ref, ...docSnap.data() }));
      const fifoSorted = entries
        .filter((entry) => entry.productId)
        .sort((a, b) =>
          [a.entryDate, a.createdAt ?? "", a.id].join("|").localeCompare([b.entryDate, b.createdAt ?? "", b.id].join("|"))
        );
      const state = new Map(entries.map((entry) => [entry.id, Math.max(0, (entry.quantity ?? 0) - (entry.consumedQty ?? 0))]));
      function consume(productId, variantId, sizeId, qty) {
        const allocations = [];
        let need = qty;
        for (const entry of fifoSorted) {
          if (need <= 0) break;
          if (entry.productId !== productId) continue;
          if ((entry.variantId ?? "") !== (variantId ?? "") || (entry.variantSizeId ?? "") !== (sizeId ?? "")) continue;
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
      const restores = new Map(); // `${productId}:${variantId ?? ""}:${sizeId ?? ""}` → qty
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
        const { allocations, short } = consume(line.productId, line.variantId, line.variantSizeId, line.qty);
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
        // #461: a talla the ficha no longer carries cannot receive pieces
        // either — same fail-closed rule, one dimension deeper.
        if (line.variantSizeId) {
          const variant = variants.find((v) => v?.id === line.variantId);
          const sizes = Array.isArray(variant?.sizes) ? variant.sizes : [];
          if (!sizes.some((s) => s?.id === line.variantSizeId)) {
            const name = snap.get("name") ?? "Una pieza";
            throw new HttpsError(
              "failed-precondition",
              `${name} ya no tiene esa talla en su ficha. Restaura la talla (o ajusta la existencia a mano) antes de reingresar estas piezas.`
            );
          }
        }
        // #524 QA (crítico): ACCUMULATE the warehouse restores per dimension —
        // the per-line variants rebuild used the ORIGINAL snapshot and the
        // second line of the same design erased the first's restore.
        const restoreKey = `${line.productId}:${line.variantId ?? ""}:${line.variantSizeId ?? ""}`;
        restores.set(restoreKey, (restores.get(restoreKey) ?? 0) + line.qty);
        units += line.qty;
      }
      const restoredDocs = new Set();
      for (const [restoreKey] of restores) {
        const [productId] = restoreKey.split(":");
        if (restoredDocs.has(productId)) continue; // one write per doc below
        restoredDocs.add(productId);
        const snap = productSnaps.get(productId);
        const variants = Array.isArray(snap.get("variants")) ? snap.get("variants") : [];
        const patch = { updatedAt: at };
        if (variants.length > 0) {
          patch.variants = variants.map((v) => {
            // This variant's restores: per-talla plus its «sin talla» shelf.
            const sizeRestores = new Map();
            let loose = 0;
            for (const [key, qty] of restores) {
              const [pid, variantId, sizeId] = key.split(":");
              if (pid !== productId || variantId !== v.id) continue;
              if (sizeId) sizeRestores.set(sizeId, (sizeRestores.get(sizeId) ?? 0) + qty);
              else loose += qty;
            }
            if (sizeRestores.size === 0 && loose === 0) return v;
            const next = { ...v, updatedAt: at };
            if (sizeRestores.size > 0) {
              next.sizes = (Array.isArray(v.sizes) ? v.sizes : []).map((s) =>
                sizeRestores.has(s.id)
                  ? { ...s, quantityOnHand: (typeof s.quantityOnHand === "number" ? s.quantityOnHand : 0) + sizeRestores.get(s.id), updatedAt: at }
                  : s
              );
            }
            if (loose !== 0) {
              next.quantityOnHand = (typeof v.quantityOnHand === "number" ? v.quantityOnHand : 0) + loose;
            }
            return next;
          });
        } else {
          const plain = restores.get(`${productId}::`) ?? 0;
          patch.quantityOnHand = FieldValue.increment(plain);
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
        intentPayload: withdrawPayload,
        lines,
        entryAllocations: [...consumption.entries()].map(([entryId, quantity]) => ({ entryId, quantity })),
        units,
        confirmedBy: by,
        confirmedAt: at,
      });
      return { withdrawn: true, units };
    });
  }
);
