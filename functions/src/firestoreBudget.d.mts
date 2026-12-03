// #605 (H2): declarations for the Firestore write budget shared by the
// trusted callables and mirrored in src/lib/pointOfSale.ts; the lockstep
// equivalence test is firestoreBudget.port.test.ts (see pointCutMath.d.mts
// for the precedent).
export declare const MAX_TRANSACTION_WRITES: number;
export declare const CUT_FIXED_WRITES: number;
export declare const STOCK_FIXED_WRITES: number;
export declare const WITHDRAW_FIXED_WRITES: number;
export declare const ANNUL_FIXED_WRITES: number;
export declare const CORRECTION_FIXED_WRITES: number;
export declare function withdrawTooLarge(distinctProducts: number, touchedEntries: number): boolean;
export declare function stockTooLarge(distinctProducts: number, newEntries: number): boolean;
