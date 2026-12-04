// #605 (H2): Firestore commits at most 500 document writes per transaction.
// Mirrors src/lib/pointOfSale.ts (the app's TypeScript source of truth);
// firestoreBudget.port.test.ts fails if these figures drift from it. The
// corte budget lives inside the plan port (pointCutMath.mjs) so client
// preview and server refusal read the same rule.

export const MAX_TRANSACTION_WRITES = 500;
/** Corte creation: per-entry updates + corte doc + close revision, reserving
 * room for a later anulación (+1 fixed) or corrección (+2 fixed) — pieces of
 * a corte that exists must always be able to come back. */
export const CUT_FIXED_WRITES = 4;
/** A retiro: one update per distinct product doc, one per consumed entry,
 * the operation document. */
export const WITHDRAW_FIXED_WRITES = 1;
/** A surtido writes each distinct warehouse product, each point entry, and the operation. */
export const STOCK_FIXED_WRITES = 1;
/** Anulación: per-entry restores + the annulment doc + the corte status
 * update + the close revision. */
export const ANNUL_FIXED_WRITES = 3;
/** Corrección: per-entry net delta + the replacement corte + the correction
 * doc + the original's status update + the close revision. */
export const CORRECTION_FIXED_WRITES = 4;

/** Can this retiro commit in ONE transaction? `distinctProducts` are the
 * product docs its lines restore; `touchedEntries` the entry docs its FIFO
 * consumption updates. */
export function withdrawTooLarge(distinctProducts, touchedEntries) {
  return distinctProducts + touchedEntries + WITHDRAW_FIXED_WRITES > MAX_TRANSACTION_WRITES;
}

/** Can this surtido commit in ONE transaction? */
export function stockTooLarge(distinctProducts, newEntries) {
  return distinctProducts + newEntries + STOCK_FIXED_WRITES > MAX_TRANSACTION_WRITES;
}
