import { publicAvailabilitySignal, publicAvailabilityValue } from "../../lib/publicAvailability";
import { closeReconciliationDocId, type CloseReconciliationDoc } from "../../lib/collectionReconciliation";
import {
  arrayRemove,
  arrayUnion,
  collection,
  deleteDoc,
  deleteField,
  doc,
  documentId,
  getDoc,
  getDocFromServer,
  getDocs,
  getDocsFromServer,
  increment,
  limit,
  onSnapshot,
  orderBy,
  query,
  runTransaction,
  setDoc,
  type Transaction,
  type Unsubscribe,
  updateDoc,
  where,
  writeBatch,
} from "firebase/firestore";
import { getFirebase } from "./config";
import {
  colorLevelLineMoves,
  combinationReservationDeltasForOrderChange,
  reservationDeltasForOrderChange,
  variantReservationDeltasForOrderChange,
} from "../../lib/inventory";
import {
  applyCombinationDelta,
  applyVariantDelta,
  isVariantProduct,
  totalStock,
  variantHasSizes,
  variantStock,
  type CombinationStockDelta,
  type VariantStockDelta,
} from "../../lib/variants";
import { mergeProductOperational } from "../../lib/productMerge";
import { purchaseExpenseAdjustment, purchaseInventoryUpdates } from "../../lib/purchases";
import { applyConversion, buildConversionPreview, routeReservationsForConversion, type ConversionMapping, type ConversionResult } from "../../lib/variantConversion";
import { linkDocId, normalizeSupplierCode, type SupplierProductLink } from "../../lib/supplierLinks";
import { variantEffectivePrice } from "../../lib/variantPrice";
import { effectivePurchaseStatus, recalcPurchaseStatus, type PurchaseExpense } from "../../types";
import { todayIso } from "../../lib/dates";
import { creditFieldCents, effectiveOrderStatus, migrateOrder, orderItems, orderTotals, paymentStatusForOrder } from "../../lib/orders";
import { rulesSignature } from "../../lib/pricingRules";
import { deliveryWithBalanceBlocked, uncoveredBalanceCents } from "../../features/orders/installments";
import { DeliveryEvidenceError, deliveryEvidenceError, deliveryValidationError, orderFullyDelivered } from "../../lib/deliveries";
import { buildManualPriceEvents, priceChangeEvent, type PriceChangeEvent, type RuleChangeEvent } from "../../lib/priceDiagnostics";
import { buildCloseSnapshot, type CloseSnapshotDoc } from "../../lib/closeAuthorization";
import { buildProfitDistributionDoc, type ProfitDistributionDoc } from "../../lib/profitDistribution";
import {
  INHERITED_DEPOSIT_PAYMENT_ID,
  docReceivedCents,
  inheritedDepositRecord,
  orderMoneyAfterPayments,
  signedAmountCents,
} from "../../features/orders/payments";
import { incidentsRefundCommittedCents, incidentsSaleAdjustmentCents, orderAmountCents } from "../../lib/orderMoney";
import { normalizeEmail, type AppUser } from "./auth";
import type { AppState, Store, Storefront, Product, ProductVariant, VariantSize, Customer, Order, Category, Supplier, Purchase, OrderPayment, OrderCreditLedgerEntry, LooseExpense, ExpenseAssignment, OrderSaleExpense, SupplyConsumption, StorePackaging, PricingRulesConfig, PricingRule, OrderDelivery, CardPayment, StoreFinancials } from "../../types";
import { applyCreditTrusted, releaseCreditTrusted } from "./creditFunctions";
import { convertOrderTrusted, type ConvertOrderResult } from "./pointFunctions";
import { IncidentEvidenceError, agreedSolutionStuckReason, incidentEvidenceError, incidentState } from "../../features/orders/incidents";
import { reconcileIncidentMoney, restitutionReleasedCents } from "../../features/orders/incidentMoney";
import type { OrderIncident, OrderIncidentEvent, RankingConfirmation, PointEntry, PointOfSale, PointExhibitor, PointOperation } from "../../types";
import { formatMoneyExact, publicPrice } from "../../lib/money";
import { tiersForStore, defaultTier } from "../../lib/pricing";

/** Private writes may succeed before this public projection is denied/fails. */
import { emptySnapshotFromCacheIsFailure, STARTUP_LOAD_ERROR } from "./startupOutage";

export class PublicCatalogProjectionError extends Error {
  readonly originalError?: unknown;

  constructor(cause?: unknown) {
    super("No se pudo actualizar el catálogo público.");
    this.name = "PublicCatalogProjectionError";
    this.originalError = cause;
  }
}

// Cloud data adapter. The cloud analog of lib/storage.ts: the StoreProvider talks
// to this when signed in. Reads are scoped to the user (super_admin sees all
// stores; a member sees only stores whose memberUids include them). Writes go to
// the entity's own doc; security rules enforce membership server-side.

export const COLLECTIONS = ["stores", "products", "categories", "suppliers", "purchases", "customers", "orders", "expenses", "points"] as const;
// #524: point-of-sale config (client-savable via saveEntity) + evidence
// (callable-only writes; never in COLLECTIONS) — merchandise entries and
// operations, plus the Exhibidores registry (pointExhibitors).
const POINT_LISTENERS = ["points", "pointEntries", "pointOperations", "pointExhibitors"] as const;
type CollectionName = (typeof COLLECTIONS)[number];

/** Load all cloud data visible to the user. */
export async function loadCloudState(user: AppUser): Promise<AppState> {
  const { db } = getFirebase();

  // Super_admins can operate every store, so they need the complete business
  // store docs (WhatsApp, storefront, pricing, and membership). Members remain
  // scoped to stores where they are members.
  let stores: Store[] = [];
  if (user.role === "super_admin") {
    const snap = await getDocs(collection(db, "stores"));
    // #554: an empty answer served from cache means the backend was
    // unreachable and nothing is cached — a load FAILURE, not "no stores".
    if (emptySnapshotFromCacheIsFailure(snap)) throw new Error(STARTUP_LOAD_ERROR);
    stores = snap.docs.map((d) => ({ ...(d.data() as Store), id: d.id }));
  } else {
    const q = query(collection(db, "stores"), where("memberUids", "array-contains", user.uid));
    const snap = await getDocs(q);
    if (emptySnapshotFromCacheIsFailure(snap)) throw new Error(STARTUP_LOAD_ERROR);
    stores = snap.docs.map((d) => ({ ...(d.data() as Store), id: d.id }));
  }

  const storeIds = stores.map((s) => s.id);

  // Fetch each entity collection scoped to the accessible stores. For a
  // super_admin this is the full collection (no `in`-query size limit); for
  // members it remains scoped to their store set.
  async function forStores<T extends { storeId: string }>(name: "products" | "categories" | "suppliers" | "purchases" | "customers" | "orders" | "expenses" | "supplierLinks" | "rankingConfirmations" | "points" | "pointEntries" | "pointOperations" | "pointExhibitors"): Promise<T[]> {
    if (storeIds.length === 0) return [];
    const q = user.role === "super_admin"
      ? collection(db, name)
      : query(collection(db, name), where("storeId", "in", storeIds));
    const snap = await getDocs(q);
    return snap.docs.map((d) => ({ ...(d.data() as T), id: d.id }));
  }

  const [products, categories, suppliers, purchases, customers, orders, expenses, supplierLinks, rankingConfirmations, points, pointEntries, pointOperations, pointExhibitors] = await Promise.all([
    forStores<Product>("products"),
    forStores<Category>("categories"),
    forStores<Supplier>("suppliers"),
    forStores<Purchase>("purchases"),
    forStores<Customer>("customers"),
    forStores<Order>("orders"),
    forStores<LooseExpense>("expenses"),
    // #211: confirmed supplier-code associations, same store scoping.
    forStores<SupplierProductLink>("supplierLinks" as never),
    forStores<RankingConfirmation>("rankingConfirmations" as never),
    // #524: points of sale, their stock evidence and the Exhibidores registry.
    forStores<PointOfSale>("points"),
    forStores<PointEntry>("pointEntries"),
    forStores<PointOperation>("pointOperations"),
    forStores<PointExhibitor>("pointExhibitors"),
  ]);

  return {
    stores,
    activeStoreId: stores[0]?.id ?? null,
    products,
    categories,
    suppliers,
    purchases,
    customers,
    orders,
    expenses,
    supplierLinks,
    rankingConfirmations,
    points,
    pointEntries,
    pointOperations,
    pointExhibitors,
  };
}

/** Subscribe to live cloud updates; returns an unsubscribe. */
export function subscribeCloudState(
  user: AppUser,
  onChange: (state: AppState) => void,
  onError?: (error: Error) => void
): Unsubscribe {
  const { db } = getFirebase();
  // Both roles subscribe to the stores they can see, then scope entity listeners
  // by those store ids (see below). A super_admin sees every full store doc;
  // members see only their member stores.
  const storesQ =
    user.role === "super_admin"
      ? collection(db, "stores")
      : query(collection(db, "stores"), where("memberUids", "array-contains", user.uid));

  // Re-load everything on any entity change. Watch all four collections so edits
  // made on another device propagate live (not just stores).
  //
  // Scoping: members use `where("storeId", "in", [...])` and must NEVER
  // receive another store's entities over the wire. A super_admin uses the
  // full entity collection, which avoids the Firestore `in` limit.
  // If the member is added to a NEW store mid-session, the scoped storesQ
  // listener fires → triggerReload → loadCloudState re-reads everything (now
  // including the new store), so the data still arrives via the full reload path.
  let timer: ReturnType<typeof setTimeout> | null = null;
  // ponytail: trailing debounce is enough — we don't need leading-edge delivery.
  // 150ms coalesces the near-simultaneous fires from a multi-collection write
  // into one loadCloudState call.
  const DEBOUNCE_MS = 150;
  const triggerReload = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(async () => {
      timer = null;
      try {
        onChange(await loadCloudState(user));
      } catch (error) {
        onError?.(error instanceof Error ? error : new Error("Firestore request failed."));
      }
    }, DEBOUNCE_MS);
  };

  const unsubscribers: Unsubscribe[] = [];
  // If teardown runs before the member's one-shot store read resolves, stop
  // registering listeners (and avoid leaking after teardown).
  let tornDown = false;

  // Stores listener is always live — storesQ is already role-scoped above.
  // #554: an empty-from-cache delivery (backend unreachable, nothing cached)
  // is an error to surface, never a "0 stores" ready state.
  unsubscribers.push(onSnapshot(
    storesQ,
    (snap) => {
      if (emptySnapshotFromCacheIsFailure(snap)) {
        onError?.(new Error(STARTUP_LOAD_ERROR));
        return;
      }
      triggerReload();
    },
    onError
  ));

  // Members use storeId-filtered listeners because Firestore rules cannot use
  // rules as filters. Super_admins can use full collection listeners because
  // their role is independent of resource data and avoids the `in` limit.
  // If a member is added to a new store mid-session, storesQ fires and the full
  // state reloads; the next subscription is scoped to the new store set.
  function registerEntityListeners(storeIds: string[]) {
    if (tornDown) return;
    if (storeIds.length === 0 && user.role !== "super_admin") return;
    for (const name of ["products", "categories", "suppliers", "purchases", "customers", "orders", "expenses", ...POINT_LISTENERS] as const) {
      const entityQ = user.role === "super_admin"
        ? collection(db, name)
        : query(collection(db, name), where("storeId", "in", storeIds));
      unsubscribers.push(onSnapshot(entityQ, triggerReload, onError));
    }
  }

  // Read accessible stores once, then register scoped listeners.
  getDocs(storesQ)
    .then((snap) => {
      // Both roles receive stores/{id} docs here; the super_admin query is global
      // and the member query is scoped by membership. Both yield store ids.
      registerEntityListeners(snap.docs.map((d) => d.id));
    })
    .catch((error) => {
      onError?.(error instanceof Error ? error : new Error("Firestore request failed."));
    });

  return () => {
    tornDown = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    for (const fn of unsubscribers) fn();
  };
}

/**
 * Control-plane projection of a store: adminStores/{id} carries only the
 * allow-listed membership metadata used by rules. Business data stays in
 * stores/{id}; super_admins may access both planes when operating a store.
 */
/**
 * Deep-clone with all `undefined` values removed (recursively), including those
 * nested inside plain objects and arrays. Firestore rejects `undefined` at any
 * depth ("Unsupported field value"). Arrays keep their order; objects with all
 * values undefined become empty objects (kept, not dropped — Firestore accepts
 * {} and null fine; we strip only the offending undefined values, not the keys
 * that hold them, to avoid silently reshaping nested docs).
 */
export function stripUndefined(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripUndefined);
  if (value && typeof value === "object" && !(value instanceof Date)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === undefined) continue;
      out[k] = stripUndefined(v);
    }
    return out;
  }
  return value;
}

export function projectAdminStore(store: { id: string } & Record<string, unknown>) {
  const out: Record<string, unknown> = { storeId: store.id };
  for (const key of ["name", "slug", "type", "ownerUid", "memberUids", "createdAt", "updatedAt"] as const) {
    if (store[key] !== undefined) out[key] = store[key];
  }
  // Defaults only when the caller passed membership (a full store object):
  // updateStore persists PATCHES now, and a partial patch must never reset the
  // control doc's invites or counters (Firestore merge keeps the stored values).
  if (store.pendingInvites !== undefined) out.pendingInvites = store.pendingInvites;
  else if (store.memberUids !== undefined) out.pendingInvites = [];
  if (store.retainedPrivacyRequestCount !== undefined) out.retainedPrivacyRequestCount = store.retainedPrivacyRequestCount;
  else if (store.memberUids !== undefined) out.retainedPrivacyRequestCount = 0;
  return out;
}

/** Upsert a single entity doc. */
export async function saveEntity(
  _user: AppUser,
  name: CollectionName,
  entity: { id: string } & Record<string, unknown>
): Promise<void> {
  const { db } = getFirebase();
  const { id, ...data } = entity;
  // Firestore rejects `undefined` field values ("Unsupported field value") —
  // including those nested in objects/arrays, e.g. a purchase line carrying
  // `price: undefined` (inventory_tiered) or `prices: undefined` (on_demand)
  // from the F3 price-edit fields. Strip undefined RECURSIVELY so any depth is
  // safe. One guard for every entity/call site (products, purchases, etc.).
  const clean = stripUndefined(data) as Record<string, unknown>;
  // Explicitly clearing a customer's assigned tier must remove the old field
  // from a merge write; omitting undefined alone would leave it in Firestore.
  if (name === "customers" && Object.prototype.hasOwnProperty.call(data, "assignedPriceTierId") && data.assignedPriceTierId === undefined) {
    clean.assignedPriceTierId = deleteField();
  }
  // Same rule for a removed manual Iconic grant (FER-05): clearing both dates
  // in the form must actually delete the field, not silently keep the old one.
  if (name === "customers" && Object.prototype.hasOwnProperty.call(data, "iconic") && data.iconic === undefined) {
    clean.iconic = deleteField();
  }
  // #184/#255: un-checking "simplified treatment" on an expense edit must
  // remove the flag from the merge write; stripping undefined alone would
  // keep the stored true and strand the supply stash as "Reconocido".
  if (name === "expenses" && Object.prototype.hasOwnProperty.call(data, "simplifiedOperation") && data.simplifiedOperation === undefined) {
    clean.simplifiedOperation = deleteField();
  }
  // #279 r2 (M1): declassifying a payment method ("Sin clasificar") must
  // REMOVE the stored field — stripping undefined alone kept the previous
  // method counting in the caja/adeudo figures forever.
  if ((name === "expenses" || name === "purchases")
    && Object.prototype.hasOwnProperty.call(data, "paymentMethod") && data.paymentMethod === undefined) {
    clean.paymentMethod = deleteField();
  }
  // #355: a "se vende por color" transition must actually swap the shelf
  // canonically. Enabling colors discards the design-level stock (each color
  // owns its own); disabling discards the color array. Without deleteField,
  // merge:true would keep the stale side alive in Firestore forever: a
  // disabled design would STILL sell by color on every other device, and a
  // converted one would show a ghost design-level shelf.
  if (name === "products") {
    if (Object.prototype.hasOwnProperty.call(data, "quantityOnHand") && data.quantityOnHand === undefined) {
      clean.quantityOnHand = deleteField();
    }
    if (Object.prototype.hasOwnProperty.call(data, "variants") && data.variants === undefined) {
      clean.variants = deleteField();
    }
  }

  // G-P02: a store write MUST also write its adminStores control doc in the SAME
  // batched write — the rules resolve membership/ownership exclusively from
  // adminStores, so a stores doc without a sibling adminStores doc has no members.
  // This single chokepoint covers every store write (create, update, invite,
  // remove, transfer) since they all flow through saveEntity("stores", ...).
  if (name === "stores") {
    const batch = writeBatch(db);
    batch.set(doc(db, "stores", id), clean, { merge: true });
    batch.set(doc(db, "adminStores", id), projectAdminStore({ ...clean, id }), { merge: true });
    await batch.commit();
    return;
  }

  // Orders are rewritten as canonical snapshots during migration/save. A full
  // replace removes legacy flat fields that merge writes would leave behind.
  await setDoc(doc(db, name, id), clean, name === "orders" ? { merge: false } : { merge: true });
}

/** #253: save ONLY the store's packaging profile. Members reach this through a
 * field-scoped rules exception (packaging + updatedAt and nothing else); the
 * adminStores batch is deliberately skipped — packaging is business content,
 * not membership/control data (G-P02 targets membership-carrying writes). */
export async function saveStorePackaging(
  store: Pick<Store, "id">,
  packaging: StorePackaging,
  updatedAt: string
): Promise<void> {
  const { db } = getFirebase();
  await setDoc(doc(db, "stores", store.id), { packaging: stripUndefined(packaging), updatedAt }, { merge: true });
}

/** #254: save the store's LEVEL rules — same member-reachable, field-scoped
 * path as packaging (#253): every settings field must stay unchanged (rules),
 * and the adminStores control batch is skipped. #280: transactional byTier
 * overlay — the Reglas editor only owns `byTier`, so a tab holding a stale
 * clone can no longer replace the whole `pricingRules` field and delete
 * category tables / product exceptions saved meanwhile elsewhere. */
export async function savePricingRules(
  store: Pick<Store, "id">,
  pricingRules: PricingRulesConfig,
  updatedAt: string
): Promise<void> {
  const { db } = getFirebase();
  const storeRef = doc(db, "stores", store.id);
  await runTransaction(db, async (tx) => {
    const snap = await tx.get(storeRef);
    if (!snap.exists()) throw new Error("No se encontró la tienda.");
    const current = (snap.data().pricingRules ?? {}) as PricingRulesConfig;
    const byTier = pricingRules.byTier ?? {};
    tx.update(storeRef, { pricingRules: stripUndefined({ ...current, byTier }), updatedAt });
  });
}

/** Thrown by saveCategoryPricingRules when the category's saved table changed
 *  since the client loaded it (P0-2): the save is REFUSED, nothing is lost,
 *  and the UI must offer to reload and re-apply. */
export class CategoryRulesConflictError extends Error {
  constructor() {
    super("La tabla de esta categoría cambió en otra sesión. Recárgala y vuelve a aplicar tus cambios.");
    this.name = "CategoryRulesConflictError";
  }
}

/** #289: PRICE-SCOPED product writes. Applies ONLY each product's `prices`
 *  map (+updatedAt) in atomic batches of 400 — stock, cost, photos or any
 *  other field edited while Fer reviewed prices can never be clobbered by a
 *  stale full-object write (that was the upsertProduct hazard). Rules path
 *  unchanged: members update their store's products with storeId untouched. */
export async function applyProductPrices(
  store: Pick<Store, "id">,
  updates: Array<{ id: string; prices: Record<string, number> }>,
  updatedAt: string,
  uid?: string,
  email?: string | null
): Promise<void> {
  const { db } = getFirebase();
  // #335 r2: read the CANONICAL previous prices so events carry real
  // anterior/nuevo pairs (+1 read per affected piece — dimensioned in the
  // issue: applies touch the pieces Fer explicitly selects).
  const previousById = new Map<string, Record<string, number> | undefined>();
  if (uid) {
    // #335 r3: Firestore evaluates ~2 rule gets per doc and caps a query at
    // 20 ACCESSES — chunks of 30 docs died with permission-denied at ≥20
    // pieces (review probe: 283 SKUs → whole apply rejected). 10 docs/chunk.
    for (let start = 0; start < updates.length; start += 10) {
      const chunk = updates.slice(start, start + 10);
      const snap = await getDocs(query(collection(db, "products"), where(documentId(), "in", chunk.map((u) => u.id))));
      for (const d of snap.docs) previousById.set(d.id, (d.data() as { prices?: Record<string, number> }).prices);
    }
  }
  // #335 r3: the production batch limit is 500 OPERATIONS (product set +
  // each event doc count separately; 283 pieces × 2 = 566 > 500). Flush by
  // operation count, not by update count.
  const WRITE_OPS_LIMIT = 400;
  let batch = writeBatch(db);
  let ops = 0;
  const flush = async () => {
    if (ops === 0) return;
    await batch.commit();
    batch = writeBatch(db);
    ops = 0;
  };
  for (const update of updates) {
    const eventCount = countEffectiveEvents(previousById.get(update.id), update.prices);
    if (ops + 1 + eventCount > WRITE_OPS_LIMIT) await flush();
    batch.set(doc(db, "products", update.id), { prices: stripUndefined(update.prices), updatedAt }, { merge: true });
    ops += 1;
    if (!uid) continue;
      // Only tiers that EFFECTIVELY changed emit an event — a rule apply that
      // leaves a piece's price alone must not claim it changed.
      const previous = previousById.get(update.id);
      for (const [tierId, next] of Object.entries(update.prices)) {
        const prev = previous?.[tierId];
        if (typeof prev !== "number" || !Number.isFinite(prev)) continue;
        if (typeof next !== "number" || !Number.isFinite(next) || prev === next) continue;
        const event = priceChangeEvent({
          intentId: `${tierId}:${prev}:${next}:${updatedAt}`,
          storeId: store.id,
          productId: update.id,
          tierId,
          previous: prev,
          next,
          uid,
          email,
          effectiveAt: updatedAt,
          origin: "rule_application",
        });
        batch.set(doc(db, "priceEvents", event.id), event as unknown as Record<string, unknown>);
        ops += 1;
      }
  }
  await flush();
}

/** #335 r3: how many price events this update will append (for operation-
 * aware batching). Mirrors the emission condition exactly. */
function countEffectiveEvents(previous: Record<string, number> | undefined, prices: Record<string, number>): number {
  let count = 0;
  for (const [tierId, next] of Object.entries(prices)) {
    const prev = previous?.[tierId];
    if (typeof prev !== "number" || !Number.isFinite(prev)) continue;
    if (typeof next !== "number" || !Number.isFinite(next) || prev === next) continue;
    count += 1;
  }
  return count;
}

/**
 * #335 r2: manual product save with its price-change events in ONE atomic
 * writeBatch — the event never lands without the price, nor the reverse.
 */
export async function saveProductWithPriceEvents(
  user: AppUser,
  existing: Product | undefined,
  product: Product
): Promise<void> {
  const { db } = getFirebase();
  const { id, ...data } = product;
  const clean = stripUndefined(data) as Record<string, unknown>;
  // #355 (review C1): the product save path MUST keep saveEntity's canonical
  // shelf swap — enabling colors discards the design-level stock, disabling
  // discards the color array. Without deleteField, merge:true keeps the stale
  // side alive in Firestore (the design still sells by color on other devices).
  if (Object.prototype.hasOwnProperty.call(data, "quantityOnHand") && data.quantityOnHand === undefined) {
    clean.quantityOnHand = deleteField();
  }
  if (Object.prototype.hasOwnProperty.call(data, "variants") && data.variants === undefined) {
    clean.variants = deleteField();
  }
  const batch = writeBatch(db);
  batch.set(doc(db, "products", id), clean, { merge: true });
  for (const event of buildManualPriceEvents({
    storeId: product.storeId,
    productId: product.id,
    updatedAt: product.updatedAt,
    uid: user.uid,
    email: user.email,
    previous: existing?.prices ? { prices: existing.prices } : undefined,
    next: { prices: product.prices },
  })) {
    batch.set(doc(db, "priceEvents", event.id), event as unknown as Record<string, unknown>);
  }
  await batch.commit();
}

/** #459: every AUTHORIZED close snapshot of the store (prior-loss history). */
export async function loadClosesForStore(storeId: string): Promise<Array<CloseSnapshotDoc & { id: string }>> {
  const { db } = getFirebase();
  const snap = await getDocs(query(collection(db, "closes"), where("storeId", "==", storeId)));
  return snap.docs
    .map((d) => ({ ...(d.data() as CloseSnapshotDoc), id: d.id }))
    .sort((a, b) => (a.period < b.period ? -1 : a.period > b.period ? 1 : (a.version ?? 0) - (b.version ?? 0)));
}

/** #459: the period's authorized profit distributions (history + cap). */
/** #631 r2: ALL of the store's repartos (any period) — resolving a
 * prior-distribution transfer needs the period it pays out, not just the
 * current one. Read-only, store-scoped by rule. */
export async function loadStoreProfitDistributions(
  storeId: string
): Promise<Array<ProfitDistributionDoc & { id: string }>> {
  const { db } = getFirebase();
  return getDocs(query(collection(db, "profitDistributions"), where("storeId", "==", storeId)))
    .then((snap) => snap.docs.map((d) => ({ ...(d.data() as ProfitDistributionDoc), id: d.id })));
}

export async function loadProfitDistributions(
  storeId: string,
  period: string
): Promise<Array<ProfitDistributionDoc & { id: string }>> {
  const { db } = getFirebase();
  const snap = await getDocs(
    query(collection(db, "profitDistributions"), where("storeId", "==", storeId), where("period", "==", period))
  );
  return snap.docs
    .map((d) => ({ ...(d.data() as ProfitDistributionDoc), id: d.id }))
    .sort((a, b) => (a.authorizedAt < b.authorizedAt ? -1 : 1));
}

/** #459: authorize a distribution — IDEMPOTENT per period; rules enforce
 * OWNER-ONLY (same contract as closes).
 * #459 r4 (CRÍTICO): existence is checked with the store-scoped QUERY — a
 * direct get of a not-yet-existing doc makes the rules dereference
 * resource.data on null and EVERY first authorization died with
 * permission-denied (verified by the review's emulator probes). The query
 * also makes a RETRY idempotent in business terms: the period's existing
 * authorization is returned untouched instead of minting a second doc with
 * a fresh timestamp id. */
export async function authorizeProfitDistribution(
  doc_: ReturnType<typeof buildProfitDistributionDoc>
): Promise<{ id: string }> {
  const { db } = getFirebase();
  // #459 r6: idempotency is per INTENT (the doc id itself is deterministic
  // in tienda+periodo+intentId). A retry after a lost response re-reads the
  // existing doc; two LEGITIMATE authorizations — even of the SAME amount —
  // carry different intents and both write. A same-intent race loses exactly
  // one writer to the immutable-doc rule and resolves to the winner.
  const ref = doc(db, "profitDistributions", doc_.id);
  const existing = await getDoc(ref);
  if (existing.exists()) return { id: doc_.id };
  try {
    await setDoc(ref, doc_ as unknown as Record<string, unknown>);
    return { id: doc_.id };
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? (error as { code?: string }).code : undefined;
    if (code === "permission-denied") {
      // The concurrent twin of THIS intent already wrote it (rules: update
      // false) — the retry contract holds.
      const winner = await getDoc(ref);
      if (winner.exists()) return { id: doc_.id };
    }
    throw error;
  }
}

/** #458: read the latest AUTHORIZED close snapshot for a period (if any). */
export async function loadLatestClose(
  storeId: string,
  period: string
): Promise<(CloseSnapshotDoc & { id: string }) | null> {
  const { db } = getFirebase();
  const snap = await getDocs(
    query(collection(db, "closes"), where("storeId", "==", storeId), where("period", "==", period))
  );
  const docs = snap.docs.map((d) => ({ ...(d.data() as CloseSnapshotDoc), id: d.id }));
  if (docs.length === 0) return null;
  return docs.sort((a, b) => (b.version ?? 0) - (a.version ?? 0))[0];
}

function pointCloseSignature(ops: PointOperation[], period: string): string {
  const contributions = ops.flatMap((op) => {
    if (op.kind === "cobro" && op.date?.slice(0, 7) === period) {
      return [[op.id, op.kind, op.date, op.method, op.amountCents]];
    }
    if (op.kind !== "corte" || op.status === "anulado" || op.effectiveDate?.slice(0, 7) !== period) return [];
    const totals = op.totals;
    return [[op.id, op.kind, op.effectiveDate, totals?.grossSaleCents, totals?.commissionCents,
      totals?.soldCostCents, totals?.pendingCostUnits, totals?.writeOffCostCents, totals?.writeOffPendingUnits]];
  });
  contributions.sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  return JSON.stringify(contributions);
}

function pointCloseConflict(): Error {
  const error = new Error("Cambió un corte o cobro de este periodo. Revisa los importes antes de confirmar el cierre.");
  error.name = "PointCloseConflict";
  return error;
}

/** #458: authorize the official close — IDEMPOTENT by deterministic doc id:
 * a retry (double click, reconnect) lands on the same doc and returns the
 * authorized snapshot without a second write. Firestore rules enforce
 * OWNER-ONLY creation (#202 closes contract); a rejected write propagates. */
export async function authorizeMonthlyClose(
  snapshot: ReturnType<typeof buildCloseSnapshot>,
  reviewedPointOperations?: PointOperation[]
): Promise<{ id: string; version: number }> {
  const { db } = getFirebase();
  // #458 r3 (UX review): a DIRECT get of a doc that may not exist makes the
  // rules dereference resource.data on null → permission-denied (the FIRST
  // close of every store was impossible). Existence is checked with the
  // store-scoped query, which the list rule covers cleanly.
  const sameIntent = await getDocs(
    query(collection(db, "closes"), where("storeId", "==", snapshot.storeId), where("id", "==", snapshot.id))
  );
  if (!sameIntent.empty) {
    const data = sameIntent.docs[0].data() as { id?: string; version?: number };
    return { id: sameIntent.docs[0].id, version: data.version ?? snapshot.version };
  }
  const revisionRef = doc(db, "adminStores", snapshot.storeId, "pointCloseRevisions", snapshot.period);
  const pointRevision = reviewedPointOperations === undefined
    ? undefined
    : (await getDocFromServer(revisionRef)).data()?.revision ?? 0;
  if (reviewedPointOperations !== undefined) {
    const ops = await getDocsFromServer(query(collection(db, "pointOperations"), where("storeId", "==", snapshot.storeId)));
    const currentOps = ops.docs.map((record) => ({ ...record.data(), id: record.id }) as PointOperation);
    const reviewed = reviewedPointOperations.filter((op) => op.storeId === snapshot.storeId);
    if (pointCloseSignature(currentOps, snapshot.period) !== pointCloseSignature(reviewed, snapshot.period)) {
      throw pointCloseConflict();
    }
  }
  try {
    await setDoc(doc(db, "closes", snapshot.id), {
      ...snapshot,
      ...(pointRevision === undefined ? {} : { pointRevision }),
    });
  } catch (error) {
    if (pointRevision !== undefined && (error as { code?: string })?.code === "permission-denied") {
      const latestRevision = (await getDocFromServer(revisionRef)).data()?.revision ?? 0;
      if (latestRevision !== pointRevision) throw pointCloseConflict();
    }
    throw error;
  }
  return { id: snapshot.id, version: snapshot.version };
}

/** #335 r2: a rule CONFIG change — its own append-only trail, recorded right
 * after the transactional config save (it changes no product price by itself). */
/** #335 (M2): the "Decisiones" history reads the store's OWN events on demand —
 * one bounded query (composite index storeId+recordedAt, deployed with the
 * release), no listener. The rules' list guard keeps foreign stores out. */
// ── #279: financial position from activation ────────────────────────────────

/**
 * T0, idempotent: returns the store's activation marker, creating it on
 * first use (the cut is IMMUTABLE afterwards — the rules enforce it).
 */
export async function ensureStoreFinancials(storeId: string): Promise<StoreFinancials> {
  const { db } = getFirebase();
  const ref = doc(db, "storeFinancials", storeId);
  const snap = await getDoc(ref);
  if (snap.exists()) return { storeId, activatedAt: snap.data().activatedAt as string };
  // The cut is the OPERATOR's calendar day (es-MX), not a UTC instant: a
  // payment captured "today" must never fall before the activation. Same
  // YYYY-MM-DD shape the app's money dates use.
  const activatedAt = todayIso();
  await setDoc(ref, { storeId, activatedAt }, { merge: true });
  const fresh = await getDoc(ref);
  return { storeId, activatedAt: (fresh.data()?.activatedAt as string) ?? activatedAt };
}

/** Bounded, on-demand load (no listener): the store's card payments. */
export async function loadCardPayments(storeId: string): Promise<CardPayment[]> {
  const { db } = getFirebase();
  const snap = await getDocs(query(collection(db, "cardPayments"), where("storeId", "==", storeId)));
  return snap.docs
    .map((d) => ({ ...(d.data() as CardPayment), id: d.id }))
    .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
}

/** One REAL card payment — append-only money evidence. */
export async function saveCardPayment(payment: CardPayment): Promise<void> {
  const { db } = getFirebase();
  await setDoc(doc(db, "cardPayments", payment.id), payment);
}

export async function loadPriceEvents(
  storeId: string,
  limitCount = 50
): Promise<Array<PriceChangeEvent | RuleChangeEvent>> {
  const { db } = getFirebase();
  const snap = await getDocs(
    query(
      collection(db, "priceEvents"),
      where("storeId", "==", storeId),
      orderBy("recordedAt", "desc"),
      limit(limitCount)
    )
  );
  return snap.docs.map((d) => ({ ...(d.data() as PriceChangeEvent | RuleChangeEvent), id: d.id }));
}

export async function recordRuleChangeEvent(event: RuleChangeEvent): Promise<void> {
  const { db } = getFirebase();
  await setDoc(doc(db, "priceEvents", event.id), event as unknown as Record<string, unknown>);
}

/** #280: save ONE category's band table transactionally. The whole
 * `pricingRules` field is replaced (merge:true at the doc level would keep a
 * deleted category alive), so the new value is built from the FRESH doc inside
 * the transaction: `byTier`, `byProduct` and every OTHER category survive by
 * construction, concurrent edits to them can no longer be clobbered by a
 * stale client config, and a `null` rules value really deletes the category.
 * P0-2: `expectedSignature` (rulesSignature of the table the client loaded)
 * is compared against the fresh doc INSIDE the transaction — a same-category
 * concurrent edit no longer silently loses to last-write-wins; the save is
 * rejected with CategoryRulesConflictError instead. Same member-reachable,
 * field-scoped write as savePricingRules. */
export async function saveCategoryPricingRules(
  store: Pick<Store, "id">,
  categoryId: string,
  rules: Record<string, PricingRule> | null,
  updatedAt: string,
  expectedSignature: string
): Promise<void> {
  const { db } = getFirebase();
  const storeRef = doc(db, "stores", store.id);
  await runTransaction(db, async (tx) => {
    const snap = await tx.get(storeRef);
    if (!snap.exists()) throw new Error("No se encontró la tienda.");
    const current = (snap.data().pricingRules ?? {}) as PricingRulesConfig;
    // Normalize: byTier is required by the type but legacy docs written before
    // this normalization can lack it — never persist a config without it.
    current.byTier = current.byTier ?? {};
    const savedNow = current.byCategory?.[categoryId] ?? null;
    if (rulesSignature(savedNow) !== expectedSignature) throw new CategoryRulesConflictError();
    const byCategory = { ...(current.byCategory ?? {}) };
    if (rules === null) delete byCategory[categoryId];
    else byCategory[categoryId] = rules;
    tx.update(storeRef, { pricingRules: stripUndefined({ ...current, byCategory }), updatedAt });
  });
}

/**
 * Single-value storefront text slots whose CLEARED state ("") must delete the
 * remote field. A write with the key omitted (undefined) would silently
 * resurrect the old value after reload (#332): the inline editor keeps "" in
 * the draft precisely so this boundary can turn it into an explicit delete.
 */
const STOREFRONT_TEXT_DELETE_SLOTS = ["shipping", "hours", "notice", "instagram"] as const;

/**
 * Storefront map ready for Firestore: undefined stripped (setDoc rejects it)
 * and cleared text slots deleted. `merge` maps them to deleteField() (the
 * batch writes with merge:true); `replace` just drops the key — a full-replace
 * set() rejects deleteField() and absence IS the deletion. Both end with the
 * field absent remotely (#332).
 */
function storefrontForWrite(storefront: Storefront, mode: "merge" | "replace"): Record<string, unknown> {
  const clean = stripUndefined(storefront) as Record<string, unknown>;
  for (const slot of STOREFRONT_TEXT_DELETE_SLOTS) {
    if (clean[slot] === "") {
      if (mode === "merge") clean[slot] = deleteField();
      else delete clean[slot];
    }
  }
  return clean;
}

/** Save editable storefront text to its private, control, and public projections atomically. */
export async function saveStorefrontBatch(store: Pick<Store, "id" | "slug">, storefront: Storefront, updatedAt: string): Promise<void> {
  const { db } = getFirebase();
  const batch = writeBatch(db);
  const clean = storefrontForWrite(storefront, "merge");
  batch.set(doc(db, "stores", store.id), { storefront: clean, updatedAt }, { merge: true });
  batch.set(doc(db, "adminStores", store.id), { storeId: store.id }, { merge: true });
  batch.set(doc(db, "publicStores", store.slug), { storeId: store.id, storefront: clean }, { merge: true });
  await batch.commit();
}

/** Delete a single entity doc. */
export async function deleteEntity(
  _user: AppUser,
  name: CollectionName,
  id: string
): Promise<void> {
  const { db } = getFirebase();
  await deleteDoc(doc(db, name, id));
}

/**
 * #375 (PO decision, 18-nov): retention with expulsion. Deleting a store
 * expels every member (memberUids emptied) and seals the control doc with
 * retainedAt. The doc SURVIVES as the retention seal — money evidence (paid
 * orders, payments, priceEvents) stays readable only by platform, because
 * isMember no longer matches anyone. The seal is one-way: rules only accept
 * the empty-membership update together with retainedAt.
 */
export async function retainStoreEvidence(_user: AppUser, storeId: string): Promise<void> {
  const { db } = getFirebase();
  await updateDoc(doc(db, "adminStores", storeId), {
    memberUids: [],
    // H3: a pending invite must never join a deleted store.
    pendingInvites: [],
    retainedAt: new Date().toISOString(),
  });
}

/** The order changed on another device after this editor loaded it. #552:
 * carries the CANONICAL current order (read inside the same transaction) so
 * the editor can offer "consult the current version" without extra reads —
 * absent when the doc belongs to another store (its data must not leak). */
export class StaleOrderError extends Error {
  constructor(public readonly current?: Order) {
    super("El pedido cambió en otro dispositivo. Vuelve a entrar para ver la versión reciente.");
    this.name = "StaleOrderError";
  }
}

/** #552: a «Nuevo pedido» save that finds the order ALREADY stored — this
 * draft's own earlier save committed, then the session lost the response or
 * the operator kept editing. NOT a cross-device conflict: the transaction
 * answers with the saved order so the editor can describe the verified
 * state and reconcile the pending capture onto it. */
export class OrderAlreadySavedError extends Error {
  constructor(public readonly current: Order) {
    super("Este pedido ya está guardado.");
    this.name = "OrderAlreadySavedError";
  }
}

export type StockAdjustment = { productId: string; quantityOnHand: number };

/**
 * Pure: apply RELATIVE deltas to the canonical quantities read inside the
 * transaction. Products missing from `canonical` (deleted concurrently, or
 * without a quantity) are skipped and reported — same tolerance the local
 * reducer has for products deleted while an order still references them.
 */
export function applyRelativeDeltas(
  canonical: Map<string, number | undefined>,
  deltas: Map<string, number>
): { updates: StockAdjustment[]; skipped: string[] } {
  const updates: StockAdjustment[] = [];
  const skipped: string[] = [];
  for (const [productId, delta] of deltas) {
    const current = canonical.get(productId);
    if (typeof current !== "number") {
      skipped.push(productId);
      continue;
    }
    updates.push({ productId, quantityOnHand: current + delta });
  }
  return { updates, skipped };
}

/**
 * #165/#168 → PO 2026-11-03 (R9): delivering with an uncovered balance is
 * ALLOWED when the operator explicitly confirms it (retroactive capture /
 * cash-on-delivery). Without the confirmation the mutation path rejects the
 * transition (the UI hiding buttons is not the guarantee); WITH it, the save
 * stamps the recorded authorization on the order doc. The message points at
 * the cobros sheet first — the saldo is doc truth, so re-registering an abono
 * that already landed would duplicate money.
 */
export class DeliveryWithBalanceError extends Error {
  constructor(public readonly balanceCents: number) {
    super("No se puede confirmar la entrega: este pedido tiene saldo pendiente. Revisa los cobros del pedido y registra solo el abono que falte.");
    this.name = "DeliveryWithBalanceError";
  }
}

/** Preserve the parent of immutable payment evidence and retained reservations. */
export class OrderEvidenceDeletionError extends Error {
  constructor() {
    super("Este pedido conserva cobros o piezas apartadas y no se puede eliminar. Conserva el pedido para revisar su historial.");
    this.name = "OrderEvidenceDeletionError";
  }
}

/**
 * Stock shortage on the canonical shelf. NOTE (PO 2026-11-03 R8): order saves
 * do NOT hard-block on shelf quantity — plan orders reserve at creation exactly
 * like ordinary ones, and the shelf may go negative (the UI surfaces the
 * existence). Retained for callers that pre-validate.
 */
export class InsufficientStockError extends Error {
  constructor(public readonly shortages: { productId: string; missing: number }[]) {
    super("No hay existencias suficientes para apartar las piezas de este pedido. Surte inventario y vuelve a intentar.");
    this.name = "InsufficientStockError";
  }
}

/**
 * Save an order using canonical stock and an idempotent operation identifier.
 *
 * #165/#168 money guarantees evaluate the ORDER DOC read inside this
 * transaction — never the caller's session: `paymentsReceivedCents` (the
 * transactional accumulator maintained by registerOrderPaymentTx) plus the
 * still-unmaterialized legacy deposit are the truth of received money, so a
 * fresh session with no payment records loaded can no longer undercount them.
 */
/** #366: an edit must never break the coverage of money that already moved
 * as saldo a favor. Returns the actionable reason to BLOCK the change, or
 * null when the edit is safe (or the order never touched credit). Deliberate
 * scope: explicit blocking + explanation — never auto-restitution. */
export function creditEditCoverageError(docData: Record<string, unknown> | undefined, next: Order): string | null {
  const consumed = creditFieldCents(docData ?? {}, "creditConsumedCents");
  const applied = creditFieldCents(docData ?? {}, "creditAppliedCents");
  if (consumed <= 0 && applied <= 0) return null; // pre-ledger document: nothing to protect
  // #366 H2 (review): the REAL received money includes the legacy
  // un-materialized deposit (#168 F2) — accumulator-only misses pre-payments
  // model docs and blocks legitimate edits with a misleading reason.
  const received = docReceivedCents((docData ?? {}) as Partial<Order> & Record<string, unknown>);
  const total = Math.round(orderTotals(next).estimatedTotal * 100);
  if (consumed > 0 && consumed > Math.max(0, received - total)) {
    return `Este pedido sostiene ${formatMoneyExact(consumed / 100)} de saldo a favor ya usados en otros pedidos y el cambio dejaría ese dinero sin respaldo. Restituye ese saldo (o quita su uso) antes de guardar este cambio.`;
  }
  if (applied > 0 && received + applied > total) {
    return `Este pedido tiene ${formatMoneyExact(applied / 100)} de saldo a favor aplicado; bajando el total quedaría ${formatMoneyExact((received + applied - total) / 100)} sin destino (no vuelve solo al pedido origen). Restituye el saldo que ya no necesita antes de guardar.`;
  }
  return null;
}

export class CreditCoverageError extends Error {}
export class CreditCustomerChangeError extends Error {}

/**
 * #461: a color-level delta on a color that NOW sells by size. That color has
 * no sellable color-level shelf, so a reservation sold without talla has no
 * obvious home:
 * - Taking pieces without a talla fails closed (the person chooses the talla).
 * - Lines re-assigned to a talla in this same change send their pieces to
 *   THAT combination (routed into `combinationDeltas`).
 * - The rest returns «sin talla» to the color's own field — the ficha shows
 *   those pieces and asks to distribute them; nothing is ever dropped.
 * Returns the delta that still belongs to the color's own field.
 */
function routeColorLevelDelta(params: {
  previous: Order | undefined;
  next: Order;
  vDelta: VariantStockDelta;
  combinationDeltas: Map<string, CombinationStockDelta>;
  productName: string;
}): number {
  const { previous, next, vDelta, combinationDeltas, productName } = params;
  const moves = colorLevelLineMoves(previous, next, vDelta.productId, vDelta.variantId);
  if (moves.some((move) => move.remapBlocked)) {
    throw new Error("Este pedido tiene una entrega registrada sin talla. Para asignar la talla, ajusta la existencia de esa talla desde la ficha del producto; el pedido conserva su registro de entrega.");
  }
  let toCombinations = 0;
  for (const move of moves) {
    if (!move.nextSizeId) continue;
    toCombinations += move.previousHeld;
    const key = `${move.productId}:${move.variantId}:${move.nextSizeId}`;
    const existing = combinationDeltas.get(key);
    combinationDeltas.set(key, {
      productId: move.productId,
      variantId: move.variantId,
      sizeId: move.nextSizeId,
      delta: (existing?.delta ?? 0) + move.previousHeld,
    });
  }
  const residual = vDelta.delta - toCombinations;
  if (residual < 0) {
    throw new Error(`${productName} se vende por talla: elige la talla en el artículo del pedido.`);
  }
  return residual;
}

export async function saveOrderWithStockTx(
  user: AppUser,
  order: Order,
  expectedRevision: number | null,
  mutationId: string,
  options?: { confirmDeliveredWithBalance?: boolean; depositCorrectionNote?: string }
): Promise<{ order: Order; stock: StockAdjustment[]; variantStock?: Array<{ productId: string; variants: ProductVariant[] }> }> {
  const { db } = getFirebase();
  const orderRef = doc(db, "orders", order.id);
  return runTransaction(db, async (tx) => {
    const snap = await tx.get(orderRef);
    const previous = snap.exists() ? migrateOrder({ ...snap.data(), id: order.id }) : undefined;
    if (previous && previous.storeId !== order.storeId) throw new StaleOrderError();
    if (previous?.lastMutationId === mutationId) return { order: previous, stock: [] };
    if (previous ? expectedRevision == null || (previous.revision ?? 0) !== expectedRevision : expectedRevision != null) {
      // #552: a create that finds the doc already stored is this draft's own
      // earlier save, not a cross-device conflict — answer with the saved
      // order so the editor can reconcile the pending capture.
      if (previous && expectedRevision == null) throw new OrderAlreadySavedError(previous);
      throw new StaleOrderError(previous);
    }
    // #368: the line an incident sits on is EVIDENCE of the agreed solution
    // (piece, quantity, historical price sustain the sale adjustment — and
    // through it, the clienta's real credit position). An editor edit that
    // removes or reshapes it re-derives a smaller effective total and invents
    // saldo a favor; fail closed BEFORE any money/stock math runs. Edits
    // unrelated to the evidence (notes, other lines) pass untouched.
    const evidenceError = incidentEvidenceError(previous, orderItems(order));
    if (evidenceError) throw new IncidentEvidenceError(evidenceError);
    // #584: delivered pieces are evidence of what the clienta received — an
    // edit that removes their line, swaps the piece, or drops below the
    // delivered count strands the append-only delivery ledger (orphan
    // evidence `pendingDeliveries` then ignores). Fail closed BEFORE any
    // money/stock math runs, same discipline as the incident guard above.
    const deliveryStrandError = previous ? deliveryEvidenceError(previous, orderItems(order)) : null;
    if (deliveryStrandError) throw new DeliveryEvidenceError(deliveryStrandError);
    // #168: the money fields belong to the payment path — an order save carries
    // them through VERBATIM from the doc read here, so a full-document write
    // can never wipe a concurrent abono's accumulator (Firestore retries this
    // transaction whenever the doc changed after this read).
    const docData = snap.data() as Record<string, unknown> | undefined;
    // #366: an edit that would strand or under-cover money already moved as
    // saldo a favor is blocked with the explanation BEFORE any money/stock
    // math runs (same fail-closed discipline as the incident evidence above).
    const coverageError = previous ? creditEditCoverageError(docData, order) : null;
    if (coverageError) throw new CreditCoverageError(coverageError);
    // #367: changing the clienta of an order that MOVED credit transfers that
    // money between people (Ana would see María's saldo; María's views lose
    // it). Block until the credit is settled — restituted or fully consumed.
    if (previous && previous.customerId !== order.customerId) {
      // Only the accumulators carry LIVE credit. The ledger is append-only
      // evidence — releaseCredit adds positive release entries and never
      // zeroes the originals — so judging raw entries would block a settled
      // credit forever. Same criterion as the delete guard (#363) and the
      // credit read models (net by accumulators, never raw entries).
      const movedCredit = creditFieldCents(docData ?? {}, "creditAppliedCents") > 0
        || creditFieldCents(docData ?? {}, "creditConsumedCents") > 0;
      if (movedCredit) {
        throw new CreditCustomerChangeError(
          "Este pedido tiene saldo a favor aplicado o generado; cambiar la clienta movería ese dinero a otra persona. Restituye el saldo (o termina su uso) antes de cambiar la clienta."
        );
      }
    }
    // #218: full saves cannot invent legacy money after payment evidence.
    // Use the RAW deposit: migration can inflate it for legacy paid orders.
    const rawDeposit = typeof docData?.deposit === "number" && Number.isFinite(docData.deposit) ? docData.deposit : 0;
    const depositPinned = docData?.inheritedDepositMaterialized === true ? rawDeposit
      : typeof docData?.paymentsReceivedCents === "number" ? Math.min(order.deposit ?? 0, rawDeposit)
      : (order.deposit ?? 0);
    // #271 (PO 2026-11-09): silently LOWERING the deposit on an order that
    // already has payment evidence erased real money from the view (legacy
    // anticipo + adjustment-created accumulator → edit down → $400 gone with
    // no trace). The silent path is gone: a lowering below the doc's raw
    // value requires the operator's motive and lands as a SIGNED correction
    // entry (who / from → to / why / when) — the #218 sanctioned repair now
    // leaves its justification too. The auto-pin above (form above raw →
    // clamps back to the doc's own value) is NOT a lowering: it writes raw.
    const correctionsCarried = Array.isArray(docData?.depositCorrections)
      ? (docData.depositCorrections as Order["depositCorrections"])
      : undefined;
    const depositLoweringWithEvidence =
      typeof docData?.paymentsReceivedCents === "number" &&
      docData?.inheritedDepositMaterialized !== true &&
      (order.deposit ?? 0) < rawDeposit;
    let depositCorrections = correctionsCarried;
    if (depositLoweringWithEvidence) {
      const note = options?.depositCorrectionNote?.trim();
      if (!note) {
        throw new Error(
          "Bajar el anticipo con cobros registrados requiere el motivo de la corrección: queda como registro firmado de quién, cuánto y por qué."
        );
      }
      depositCorrections = [
        ...(correctionsCarried ?? []),
        { from: rawDeposit, to: depositPinned, note, by: user.uid, at: new Date().toISOString() },
      ];
    }
    const next: Order = {
      ...order,
      deposit: depositPinned,
      // A caller can neither erase existing evidence nor invent it on create.
      // Only the canonical doc (or the payment transaction) owns these fields.
      installmentsReservedAt: previous?.installmentsReservedAt,
      lastPaymentId: typeof docData?.lastPaymentId === "string" ? docData.lastPaymentId : undefined,
      paymentsRevision: typeof docData?.paymentsRevision === "number" ? docData.paymentsRevision : undefined,
      paymentsReceivedCents: typeof docData?.paymentsReceivedCents === "number" ? docData.paymentsReceivedCents : undefined,
      inheritedDepositMaterialized: docData?.inheritedDepositMaterialized === true ? true : undefined,
      // #189 (review F1): the credit fields belong to the compensation
      // transactions exactly like the money fields above — an order save
      // carries them through VERBATIM so a full-document write can never wipe
      // a compensation (which would double-charge or invent money depending
      // on which side is edited). Only applyCustomerCreditTx / release-
      // CustomerCreditTx may write them.
      creditAppliedCents: typeof docData?.creditAppliedCents === "number" ? docData.creditAppliedCents : undefined,
      creditConsumedCents: typeof docData?.creditConsumedCents === "number" ? docData.creditConsumedCents : undefined,
      creditLedger: Array.isArray(docData?.creditLedger) ? (docData.creditLedger as Order["creditLedger"]) : undefined,
      // #203: same verbatim discipline — incidents (append-only evidence on
      // this order) belong to the incident transactions, never to a form save.
      incidents: Array.isArray(docData?.incidents) ? (docData.incidents as Order["incidents"]) : undefined,
      // #333: deliveries are append-only evidence owned by registerDeliveryTx;
      // an ordinary save carries them verbatim and can never edit or drop them.
      deliveries: Array.isArray(docData?.deliveries) ? (docData.deliveries as Order["deliveries"]) : undefined,
      // #370: the signed "delivered with balance" authorization (who/when/how
      // much) is evidence stamped by the R9 delivery gate — an ordinary save
      // carries it verbatim and can never drop it. A FRESH delivery stamps
      // newer values below, after this carry.
      deliveredWithBalanceCents: typeof docData?.deliveredWithBalanceCents === "number" ? docData.deliveredWithBalanceCents : undefined,
      deliveredWithBalanceConfirmedAt: typeof docData?.deliveredWithBalanceConfirmedAt === "string" ? docData.deliveredWithBalanceConfirmedAt : undefined,
      deliveredWithBalanceConfirmedBy: typeof docData?.deliveredWithBalanceConfirmedBy === "string" ? docData.deliveredWithBalanceConfirmedBy : undefined,
      // #271: deposit corrections are append-only signed evidence; a form
      // save carries them verbatim (plus its own entry on a justified lowering).
      ...(depositCorrections ? { depositCorrections } : {}),
      // #184: saleExpenses (loose-expense charges and supply consumptions)
      // belong to the expense transactions — same verbatim carry (review F1).
      saleExpenses: Array.isArray(docData?.saleExpenses) ? (docData.saleExpenses as Order["saleExpenses"]) : undefined,
      // #524: the point link belongs to the conversion callable — an ordinary
      // save carries it verbatim and can never drop or invent it.
      convertedToPointId: typeof docData?.convertedToPointId === "string" ? docData.convertedToPointId : undefined,
    };
    next.paymentStatus = paymentStatusForOrder(next);
    // Received money per the doc: the stored accumulator plus the deposit in
    // this save (a deposit captured in the same edit also counts) — the
    // conservative max, since records are immutable evidence. The accumulator
    // alone is what TRIGGERS the delivery gate for plan-less orders (#168 F1).
    const docMoney = {
      accumulatorCents: Math.max(previous?.paymentsReceivedCents ?? 0, next.paymentsReceivedCents ?? 0),
      receivedCents: Math.max(docReceivedCents(previous ?? {}), docReceivedCents(next)),
    };
    // #165/#168 F2: converting an ordinary order that already received money
    // marks the reservation immediately — an open ordinary order already held
    // the pieces, so the mark lands with zero stock delta.
    if (next.installments && !previous?.installments && docMoney.receivedCents > 0 && !next.installmentsReservedAt) {
      next.installmentsReservedAt = new Date().toISOString();
    }
    // #380 prototype: an edit can never invalidate the balance that backs
    // another sale — after this save, the order's fresh surplus (received
    // minus effective total, refunds committed blocking it like the read
    // model) must still cover the credit it mirrors as consumed. Without
    // this, raising the total (or lowering received money) on the ORIGIN
    // would retroactively unback a sister order's applied credit.
    {
      const consumedNow = typeof docData?.creditConsumedCents === "number" && Number.isSafeInteger(docData.creditConsumedCents)
        ? Math.max(0, docData.creditConsumedCents)
        : 0;
      if (consumedNow > 0) {
        const itemsCents = orderItems(next).reduce((sum, item) => sum + orderAmountCents(item.unitPrice, item.quantity), 0);
        const adjustmentsCents = incidentsSaleAdjustmentCents(next.incidents);
        const receivedCents = Math.max(docReceivedCents(next), docReceivedCents(previous ?? {}));
        const refundCommittedCents = incidentsRefundCommittedCents(next.incidents);
        const surplusAfter = Math.max(0, receivedCents - Math.max(0, itemsCents + adjustmentsCents) - refundCommittedCents);
        if (surplusAfter < consumedNow) {
          throw new CreditCoverageError(
            `Este pedido respalda ${consumedNow / 100} pesos de saldo a favor que otra venta ya usa; la edición dejaría ese saldo sin respaldo (${surplusAfter / 100} disponibles tras el cambio). Devuelve el saldo primero o corrige la edición.`
          );
        }
      }
    }
    // #165/#168 F1 → PO 2026-11-03 (R9): the transition INTO delivered still
    // fires the gate for a plan order or any order with registered cobros
    // whose doc money does not cover the total — but the operator may now
    // EXPLICITLY confirm delivering with a saldo (retroactive capture /
    // contraentrega). Unconfirmed → reject; confirmed → stamp the recorded
    // authorization. Removing the plan with a saldo changes nothing.
    const delivering =
      effectiveOrderStatus(next) === "delivered" &&
      (!previous || effectiveOrderStatus(previous) !== "delivered");
    if (delivering && deliveryWithBalanceBlocked(next, docMoney)) {
      // #189 (review F2): the recorded saldo is the NET uncovered figure —
      // saldo a favor already applied to this order counts as covered, the
      // same "Pendiente por pagar" every read model shows.
      const saldoCents = uncoveredBalanceCents(next, docMoney);
      if (!options?.confirmDeliveredWithBalance) {
        throw new DeliveryWithBalanceError(saldoCents);
      }
      next.deliveredWithBalanceCents = saldoCents;
      next.deliveredWithBalanceConfirmedAt = new Date().toISOString();
      next.deliveredWithBalanceConfirmedBy = user.uid;
    }
    const deltas = reservationDeltasForOrderChange(previous, next);
    // #124: per-exact-color reservations — a variant line moves its color's
    // stock inside the same transaction (cancel/restore comes free from the
    // delta model). Fail-closed on a missing color: stock never lands on the
    // design level by accident.
    const variantDeltas = variantReservationDeltasForOrderChange(previous, next);
    // #461: size lines move their EXACT color×size shelf in the same
    // transaction — never the color's, never the design's.
    const combinationDeltas = combinationReservationDeltasForOrderChange(previous, next);
    const canonical = new Map<string, number | undefined>();
    const shortages: { productId: string; missing: number }[] = [];
    for (const [productId, delta] of deltas) {
      const product = await tx.get(doc(db, "products", productId));
      if (product.exists() && product.data().storeId !== order.storeId) throw new Error("El producto pertenece a otra tienda.");
      if (product.exists() && product.data().status === "archived" && delta < 0) {
        const name = (product.data().name as string | undefined) ?? "Esta pieza";
        throw new Error(`${name} está archivada porque se unió a otra ficha; actualiza el pedido para elegir la pieza disponible antes de guardar.`);
      }
      // #124/M2: a legacy line (no color) on a design that NOW sells by color
      // would take phantom, unsellable stock — fail closed and say which
      // product. Releases still land at the design level (real pieces back on
      // a visible shelf) so an old order can always be cancelled.
      const productIsVariant = product.exists() && isVariantProduct({ variants: (product.data().variants as Product["variants"]) ?? [] });
      if (productIsVariant && delta < 0) {
        const name = (product.data().name as string | undefined) ?? "una pieza";
        throw new Error(`${name} ya se vende por color: elige el color en el artículo del pedido.`);
      }
      let current = product.exists() ? product.data().quantityOnHand as number | undefined : undefined;
      // #124/M2: a legacy-line RELEASE on a variant design lands on its
      // design-level shelf — seeded at 0 when the field was never used, so
      // the release is never dropped into the skipped bucket.
      if (productIsVariant && delta > 0 && typeof current !== "number") current = 0;
      canonical.set(productId, current);
      // Expanding an existing reservation uses the same sufficiency guarantee
      // as its first abono. Releases remain possible even with a prior shortage.
      if (next.installmentsReservedAt && delta < 0 && typeof current === "number" && current + delta < 0) {
        shortages.push({ productId, missing: -(current + delta) });
      }
    }
    if (shortages.length > 0) throw new InsufficientStockError(shortages);
    const { updates } = applyRelativeDeltas(canonical, deltas);
    const at = new Date().toISOString();
    // Variant writes: read the design doc canonically, apply each color delta
    // to the variant's own quantityOnHand, write the whole variants array.
    const variantWrites = new Map<string, unknown[]>();
    const releases = new Map<string, number>();
    for (const vDelta of variantDeltas.values()) {
      const product = await tx.get(doc(db, "products", vDelta.productId));
      if (product.exists() && product.data().storeId !== order.storeId) throw new Error("El producto pertenece a otra tienda.");
      if (product.exists() && product.data().status === "archived" && vDelta.delta < 0) {
        const name = (product.data().name as string | undefined) ?? "Esta pieza";
        throw new Error(`${name} está archivada porque se unió a otra ficha; actualiza el pedido para elegir la pieza disponible antes de guardar.`);
      }
      // A deleted design has no shelf to return stock to, just like a
      // deleted non-variant product. A new reservation must still fail.
      if (!product.exists() && vDelta.delta > 0) continue;
      const data = product.exists() ? product.data() as Record<string, unknown> : {};
      const variants = data.variants as Product["variants"];
      const variant = variants?.find((v) => v.id === vDelta.variantId);
      // #124/M3: a vanished color — the release (cancellation) returns REAL
      // pieces somewhere visible: the design-level shelf. A take always fails
      // closed (you cannot reserve a color that no longer exists).
      if (!isVariantProduct({ variants }) || !variant) {
        if (vDelta.delta > 0) {
          // Route through the SINGLE product-level write below (never a second
          // tx.update on the same doc — last-write-wins would lose one).
          const existing = releases.get(vDelta.productId);
          releases.set(vDelta.productId, (existing ?? 0) + vDelta.delta);
          continue;
        }
        throw new Error(isVariantProduct({ variants })
          ? "El color elegido ya no existe en este diseño."
          : "Esa pieza ya no se vende por color; revisa el pedido.");
      }
      // #461: a color that sells by size has no sellable color-level shelf.
      if (variantHasSizes(variant)) {
        vDelta.delta = routeColorLevelDelta({
          previous, next, vDelta, combinationDeltas,
          productName: (product.data()?.name as string | undefined) ?? "Esta pieza",
        });
        if (vDelta.delta === 0) continue;
      }
      if (next.installmentsReservedAt && vDelta.delta < 0) {
        const current = typeof variant.quantityOnHand === "number" ? variant.quantityOnHand : 0;
        if (current + vDelta.delta < 0) {
          throw new InsufficientStockError([{ productId: vDelta.productId, missing: -(current + vDelta.delta) }]);
        }
      }
      let working = variants!;
      const accumulated = variantWrites.get(vDelta.productId) as Product["variants"] | undefined;
      if (accumulated) working = accumulated;
      const nextVariants = applyVariantDelta({ variants: working }, vDelta.variantId, vDelta.delta, at);
      if (!nextVariants) throw new Error("El color elegido ya no existe en este diseño.");
      variantWrites.set(vDelta.productId, nextVariants);
    }
    // #461: combination writes share the same doc-level accumulation as color
    // writes. A take of a vanished combination fails closed; a release of a
    // vanished combination returns the real pieces to the visible design
    // shelf (same rule as vanished colors, M3).
    for (const cDelta of combinationDeltas.values()) {
      const product = await tx.get(doc(db, "products", cDelta.productId));
      if (product.exists() && product.data().storeId !== order.storeId) throw new Error("El producto pertenece a otra tienda.");
      if (product.exists() && product.data().status === "archived" && cDelta.delta < 0) {
        const name = (product.data().name as string | undefined) ?? "Esta pieza";
        throw new Error(`${name} está archivada porque se unió a otra ficha; actualiza el pedido para elegir la pieza disponible antes de guardar.`);
      }
      if (!product.exists() && cDelta.delta > 0) continue;
      const data = product.exists() ? product.data() as Record<string, unknown> : {};
      const variants = data.variants as Product["variants"];
      const variant = variants?.find((v) => v.id === cDelta.variantId);
      const size = variant?.sizes?.find((sz) => sz.id === cDelta.sizeId);
      if (!isVariantProduct({ variants }) || !variant) {
        if (cDelta.delta > 0) {
          releases.set(cDelta.productId, (releases.get(cDelta.productId) ?? 0) + cDelta.delta);
          continue;
        }
        throw new Error("La talla elegida ya no existe en este diseño.");
      }
      if (!size) {
        if (cDelta.delta < 0) throw new Error("La talla elegida ya no existe en este diseño.");
        // The talla is gone but its color remains: the real pieces return to
        // the color «sin talla» — visible on the card, distributed from the
        // ficha — never to the design shelf the app ignores for color designs.
        const working = (variantWrites.get(cDelta.productId) ?? variants!) as ProductVariant[];
        const nextVariants = applyVariantDelta({ variants: working }, cDelta.variantId, cDelta.delta, at);
        if (!nextVariants) throw new Error("El color elegido ya no existe en este diseño.");
        variantWrites.set(cDelta.productId, nextVariants);
        continue;
      }
      if (next.installmentsReservedAt && cDelta.delta < 0) {
        const current = typeof size.quantityOnHand === "number" ? size.quantityOnHand : 0;
        if (current + cDelta.delta < 0) {
          throw new InsufficientStockError([{ productId: cDelta.productId, missing: -(current + cDelta.delta) }]);
        }
      }
      const working = (variantWrites.get(cDelta.productId) ?? variants!) as ProductVariant[];
      const nextSizes = applyCombinationDelta({ variants: working }, cDelta.variantId, cDelta.sizeId, cDelta.delta, at);
      if (!nextSizes) throw new Error("La talla elegida ya no existe en este diseño.");
      variantWrites.set(cDelta.productId, nextSizes);
    }
    const saved = { ...next, revision: (previous?.revision ?? 0) + 1, lastMutationId: mutationId, updatedAt: at };
    // Merge vanished-color releases into the same product-level updates (or
    // add them from the canonically-read value).
    const finalUpdates = [...updates];
    for (const [productId, release] of releases) {
      const target = finalUpdates.find((u) => u.productId === productId);
      if (target) target.quantityOnHand += release;
      else {
        const releaseSnap = await tx.get(doc(db, "products", productId));
        const current = typeof (releaseSnap.data() as Record<string, unknown> | undefined)?.quantityOnHand === "number"
          ? ((releaseSnap.data() as Record<string, unknown>).quantityOnHand as number)
          : 0;
        finalUpdates.push({ productId, quantityOnHand: current + release });
      }
    }
    for (const update of finalUpdates) tx.update(doc(db, "products", update.productId), { quantityOnHand: update.quantityOnHand, updatedAt: at });
    for (const [productId, variants] of variantWrites) tx.update(doc(db, "products", productId), { variants, updatedAt: at });
    const { id, ...data } = saved;
    tx.set(orderRef, stripUndefined(data) as Record<string, unknown>, { merge: false });
    // #124/H1-twin: the caller reconciles in-memory state and republishes the
    // public signal from these — the color shelves must ride along.
    const variantStock = [...variantWrites.entries()].map(([productId, variants]) => ({
      productId,
      variants: variants as ProductVariant[],
    }));
    return { order: saved, stock: finalUpdates, ...(variantStock.length > 0 ? { variantStock } : {}) };
  });
}

export type OrderPaymentsResult = { payments: OrderPayment[]; order: Order };

/** Bracket server receipt details with a stable parent version, never cached success. */
export async function fetchOrderPayments(orderId: string): Promise<OrderPaymentsResult> {
  const { db } = getFirebase();
  const ref = doc(db, "orders", orderId);
  const before = await getDocFromServer(ref);
  if (!before.exists()) throw new Error("No se encontró el pedido.");
  const snap = await getDocsFromServer(collection(db, "orders", orderId, "payments"));
  const parent = await getDocFromServer(ref);
  if (!parent.exists()) throw new Error("No se encontró el pedido.");
  if ((before.data().paymentsRevision ?? 0) !== (parent.data().paymentsRevision ?? 0)) {
    throw new Error("Los cobros cambiaron mientras se cargaban. Vuelve a cargar el detalle.");
  }
  return {
    payments: snap.docs.map((d) => ({ ...(d.data() as OrderPayment), id: d.id }))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)),
    order: migrateOrder({ ...parent.data(), id: orderId }),
  };
}

/**
 * Register one payment on its order, idempotently (#123). The record id is
 * stable per user intent: a retry first re-reads the doc and returns it without
 * writing, so resends never duplicate. In the SAME transaction, the legacy
 * `deposit` is materialized once as an inherited record (deterministic id)
 * carrying the date/method supplied by the operator — estimated when unknown,
 * never left as "unknown" (PO decision 2026-11-03). Materialization only rides
 * along a real payment, never an adjustment — and the order's doc-level money
 * accumulator `paymentsReceivedCents` absorbs the registration's signed cents
 * (#168), so the document is always the truth of received money. Payment docs
 * are create-only evidence (see firestore.rules); corrections are new signed
 * records, which is why this path never updates an existing PAYMENT doc (the
 * parent order doc only gains the accumulator + reservation fields).
 *
 * #165 → PO 2026-11-03 (R8): plan orders reserve their quantities AT CREATION
 * (same contribution model as ordinary orders), so an abono never moves stock
 * here. The FIRST confirmed positive abono still stamps the
 * `installmentsReservedAt` witness on the order doc — money-backed stock is
 * never released by cancellation alone. Insufficient stock surfaces at order
 * creation, not at payment time.
 */
export async function registerOrderPaymentTx(
  payment: OrderPayment,
  inherited?: { method: "cash" | "transfer"; date: string }
): Promise<OrderPaymentsResult> {
  const { db } = getFirebase();
  const orderRef = doc(db, "orders", payment.orderId);
  let attempts = 0;
  let observed: Record<string, unknown> | undefined;
  const register = () => runTransaction(db, async (tx) => {
    observed = undefined;
    attempts += 1;
    // READ PHASE (Firestore requires every read before any write).
    const paymentsRef = collection(db, "orders", payment.orderId, "payments");
    const paymentRef = doc(paymentsRef, payment.id);
    const orderSnap = await tx.get(orderRef);
    observed = orderSnap.data();
    if (!orderSnap.exists()) throw new Error("No se encontró el pedido.");
    if ((orderSnap.data().storeId ?? "") !== payment.storeId) {
      throw new Error("El pedido pertenece a otra tienda.");
    }
    const order = migrateOrder({ ...orderSnap.data(), id: payment.orderId });
    const existing = await tx.get(paymentRef);
    if (existing.exists()) {
      const receipt = existing.data() as OrderPayment;
      if (receipt.amount !== payment.amount || receipt.kind !== payment.kind || receipt.method !== payment.method
          || (payment.kind === "payment" && receipt.date !== payment.date)
          || (receipt.note ?? "") !== (payment.note ?? "") || receipt.createdBy !== payment.createdBy) {
        throw new Error("Este intento ya tiene otros datos guardados. Revisa los cobros antes de continuar.");
      }
      return { payments: [receipt], order };
    }
    // #369: a cancelled order admits NO new cobros — the money has no exit
    // (compensations exclude cancelled orders, incidents reject them, and it
    // cannot be deleted with evidence). Signed adjustments (a devolución's
    // evidence) stay: the full exit path is a separate PO decision (#369).
    if (payment.kind === "payment" && effectiveOrderStatus(order) === "cancelled") {
      throw new Error("Este pedido está cancelado: no se pueden registrar cobros.");
    }
    // #474 (QA 18-nov): on a CANCELLED order, a refund (negative adjustment) is
    // the OWNER's call alone. The UI hides the form for members; this is the
    // authoritative guard for any other client (rules repeat it server-side).
    if (payment.kind === "adjustment" && payment.amount < 0 && effectiveOrderStatus(order) === "cancelled") {
      const adminStoreSnap = await tx.get(doc(db, "adminStores", order.storeId));
      const ownerUid = adminStoreSnap.get("ownerUid") as string | undefined;
      let superAdmin = false;
      if (ownerUid !== payment.createdBy) {
        const actorSnap = await tx.get(doc(db, "users", payment.createdBy));
        superAdmin = actorSnap.get("role") === "super_admin";
      }
      if (ownerUid !== payment.createdBy && !superAdmin) {
        throw new Error("Solo la dueña de la tienda puede registrar la devolución de un pedido cancelado.");
      }
    }
    // Inherited deposit materialization (#123, PO 2026-11-03): only a real
    // payment carries it, and the operator-supplied date/method is required.
    const inheritedInput = payment.kind === "payment" ? inherited : undefined;
    const inheritedRef = doc(paymentsRef, INHERITED_DEPOSIT_PAYMENT_ID);
    const inheritedSnap = await tx.get(inheritedRef);
    let inheritedRecord: OrderPayment | null = null;
    if (payment.kind === "payment" && !inheritedSnap.exists()) {
      const deposit = orderSnap.data().deposit;
      const pending = typeof deposit === "number" ? deposit : 0;
      if (pending > 0 && !inheritedInput) {
        throw new Error("Captura la fecha y el método del anticipo previo.");
      }
      inheritedRecord = inheritedDepositRecord(
        payment.orderId,
        payment.storeId,
        pending,
        payment.createdBy,
        inheritedInput as { method: "cash" | "transfer"; date: string }
      );
    }

    // PO 2026-11-03 (R8): plan orders reserve stock AT CREATION like ordinary
    // ones — an abono no longer moves stock. The first positive abono only
    // STAMPS the `installmentsReservedAt` witness (money-backed stock is never
    // released by cancellation alone); no revision bump is needed because the
    // reservation already happened on the order's own save. (`order` comes from
    // the early-return block above.)
    const firstPositiveAbono = payment.kind === "payment" && payment.amount > 0;

    // WRITE PHASE — one atomic commit: evidence, witness, and the doc-level
    // money accumulator (#168). The accumulator folds this registration's
    // signed cents (and the inherited deposit's, exactly once when it
    // materializes) into `paymentsReceivedCents`, so the ORDER DOC is the
    // truth of received money — a fresh session cannot undercount it.
    // Unsafe precision aborts the whole registration (fail-closed on writes).
    let savedCents: number;
    try {
      savedCents = signedAmountCents(payment.amount) + (inheritedRecord ? signedAmountCents(inheritedRecord.amount) : 0);
    } catch (error) {
      if (error instanceof RangeError) {
        throw new Error("El monto del cobro excede la precisión admitida.");
      }
      throw error;
    }
    // #270 (PO 2026-11-09): a subtract adjustment is capped at what THIS order
    // received — `paymentsReceivedCents` never crosses into negative territory
    // (phantom debt that a compensation would drain from a sister order's real
    // saldo a favor). The pending inherited deposit is NOT subtractable: it is
    // not in the accumulator yet. firestore.rules enforces the same invariant
    // server-side; this guard fails with a human, actionable message instead
    // of a raw PERMISSION_DENIED. A legacy negative can only climb (Sumar).
    if (payment.kind === "adjustment" && savedCents < 0) {
      const acc = orderSnap.data().paymentsReceivedCents;
      const current = typeof acc === "number" && Number.isFinite(acc) ? acc : 0;
      if (current + savedCents < 0) {
        throw new Error(
          `El ajuste excede lo recibido en este pedido. Puedes restar hasta ${formatMoneyExact(Math.max(0, current) / 100)}.`
        );
      }
      // #366 (criterio 2, review H1): money already consumed as saldo a favor
      // by sister orders cannot leave through the adjustment door. The real
      // invariant (same one creditMath/orderTotals enforce) is
      //   received − effectiveTotal − refundCommitted ≥ consumed
      // so the ceiling SUBTRACTS the order's effective total — an
      // accumulator-only ceiling left a breach exactly equal to the total.
      const sustainedCredit = typeof orderSnap.data().creditConsumedCents === "number"
        && Number.isSafeInteger(orderSnap.data().creditConsumedCents)
        ? Math.max(0, orderSnap.data().creditConsumedCents as number) : 0;
      if (sustainedCredit > 0) {
        const fresh = { ...order, ...orderSnap.data() } as Partial<Order> & Record<string, unknown>;
        const receivedCents = Math.max(docReceivedCents(fresh), docReceivedCents(order));
        const itemsCents = orderItems(fresh as Order).reduce((sum, item) => sum + orderAmountCents(item.unitPrice, item.quantity), 0);
        const effectiveCents = Math.max(0, itemsCents + incidentsSaleAdjustmentCents((fresh as Order).incidents));
        const refundCommitted = incidentsRefundCommittedCents((fresh as Order).incidents);
        const ceiling = Math.max(0, receivedCents - effectiveCents - refundCommitted - sustainedCredit);
        const subtractCents = -savedCents;
        if (subtractCents > ceiling) {
          throw new Error(
            `Este pedido sostiene ${formatMoneyExact(sustainedCredit / 100)} de saldo a favor ya usados en otros pedidos y ya no tiene excedente libre. Puedes restar hasta ${formatMoneyExact(ceiling / 100)}.`
          );
        }
      }
    }
    const money = orderMoneyAfterPayments(orderSnap.data(), savedCents, !!inheritedRecord);
    const previousPaymentsRevision = orderSnap.data().paymentsRevision ?? 0;
    const paymentsRevision = previousPaymentsRevision + 1;
    if (!Number.isSafeInteger(previousPaymentsRevision) || previousPaymentsRevision < 0 || !Number.isSafeInteger(paymentsRevision)) {
      throw new Error("La versión de cobros del pedido no es válida.");
    }
    const receipt = { ...payment, amountCents: signedAmountCents(payment.amount) };
    const saved: OrderPayment[] = [];
    if (inheritedRecord) {
      const evidence = { ...inheritedRecord, amountCents: signedAmountCents(inheritedRecord.amount) };
      tx.set(inheritedRef, stripUndefined(evidence) as Record<string, unknown>);
      saved.push(evidence);
    }
    const witnessAt =
      order.installments && !order.installmentsReservedAt && firstPositiveAbono
        ? new Date().toISOString()
        : undefined;
    tx.update(orderRef, {
      paymentsReceivedCents: increment(savedCents),
      lastPaymentId: payment.id,
      paymentsRevision: increment(1),
      ...(money.inheritedDepositMaterialized ? { inheritedDepositMaterialized: true } : {}),
      ...(witnessAt ? { installmentsReservedAt: witnessAt } : {}),
    });
    tx.set(paymentRef, stripUndefined(receipt) as Record<string, unknown>);
    saved.push(receipt);
    return {
      payments: saved,
      order: {
        ...order, ...money, lastPaymentId: payment.id, paymentsRevision,
        ...(witnessAt ? { installmentsReservedAt: witnessAt } : {}),
      },
    };
  }, { maxAttempts: 5 - attempts });

  while (attempts < 5) {
    observed = undefined;
    try {
      return await register();
    } catch (error) {
      // A concurrent first abono can make the immutable reservation/deposit
      // proof stale before the emulator reports ABORTED. Retry PERMISSION_DENIED
      // only when a SERVER read proves that this transaction's parent changed.
      // Real authorization/content failures stay failures; intent ids are stable.
      const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
      if (code !== "permission-denied" || !observed || attempts >= 5) throw error;
      const latest = await getDocFromServer(orderRef);
      const current = latest.data();
      const changed = current && ["revision", "paymentsReceivedCents", "lastPaymentId", "paymentsRevision", "inheritedDepositMaterialized", "installmentsReservedAt"]
        .some((key) => current[key] !== observed![key]);
      if (!changed) throw error;
    }
  }
  throw new Error("No se pudo registrar el cobro. Revisa los cobros guardados antes de reintentarlo.");
}

/**
 * #455 r5: register the legacy deposit's DATE and METHOD without a new cobro.
 * The "anticipo total al crear" order has nothing left to collect, so no
 * future payment would ever date that money — and the monthly close needs the
 * date to answer "¿cuánto entró de verdad?". Creates the inherited_deposit
 * receipt (operator-supplied date/method, estimated when she does not
 * remember — PO 2026-11-03) and births the accumulator from it, exactly once.
 * The rules accept this shape ONLY here: no accumulator yet, deposit and
 * lastPaymentId untouched, revision +1.
 */
export async function materializeInheritedDepositTx(params: {
  orderId: string;
  storeId: string;
  input: { method: "cash" | "transfer"; date: string };
  by: string;
}): Promise<{ order: Order }> {
  const { db } = getFirebase();
  const { orderId, storeId, input, by } = params;
  const orderRef = doc(db, "orders", orderId);
  await runTransaction(db, async (tx) => {
    const snap = await tx.get(orderRef);
    if (!snap.exists()) throw new Error("No se encontró el pedido.");
    const data = snap.data() as Record<string, unknown>;
    if ((data.storeId ?? "") !== storeId) throw new Error("El pedido pertenece a otra tienda.");
    if (data.inheritedDepositMaterialized === true) throw new Error("El anticipo ya está registrado.");
    if ("paymentsReceivedCents" in data) {
      throw new Error("El pedido ya tiene cobros: la fecha del anticipo se registra junto con el siguiente cobro.");
    }
    const inheritedRef = doc(db, "orders", orderId, "payments", INHERITED_DEPOSIT_PAYMENT_ID);
    const inheritedSnap = await tx.get(inheritedRef);
    if (inheritedSnap.exists()) throw new Error("El anticipo ya está registrado.");
    const deposit = typeof data.deposit === "number" && Number.isFinite(data.deposit) ? data.deposit : 0;
    // inheritedDepositRecord validates the method/date with Spanish errors and
    // returns null when there is nothing to register.
    const record = inheritedDepositRecord(orderId, storeId, deposit, by, input);
    if (!record) throw new Error("Este pedido no tiene un anticipo pendiente de registrar.");
    tx.set(inheritedRef, stripUndefined({ ...record, amountCents: signedAmountCents(record.amount) }) as Record<string, unknown>);
    tx.update(orderRef, {
      paymentsReceivedCents: increment(signedAmountCents(record.amount)),
      inheritedDepositMaterialized: true,
      paymentsRevision: increment(1),
      updatedAt: new Date().toISOString(),
    });
  });
  const fresh = await getDoc(orderRef);
  return { order: migrateOrder({ ...(fresh.data() as Record<string, unknown>), id: orderId }) };
}

/**
 * #189/#380: apply ONE planned compensation between two orders of the same
 * clienta and store. The write is the TRUSTED applyCredit callable — the
 * rules deny every client write to the credit fields, and the callable
 * re-validates the planned amount against the FRESH docs inside its own
 * transaction (same clienta, nobody cancelled, real surplus ≥ amount, real
 * pending ≥ amount), then writes the full pair — destination accumulator +
 * immutable ledger entry, origin `creditConsumedCents` mirror, revision
 * bumps — atomically. Idempotent on the entry id: a retry that finds it
 * already persisted returns success without applying twice. A stale plan
 * (concurrent cobro, edited total) aborts with the historical "cambió
 * mientras se aplicaba" wording so callers treat it as the expected
 * concurrency it is; the listener round-trip replans. The callable stamps
 * `at`/`by` itself — the planned entry's values ride along unused. */
export async function applyCustomerCreditTx(params: {
  entry: OrderCreditLedgerEntry;
  /** Destination order: the pending balance being compensated. */
  orderId: string;
  storeId: string;
}): Promise<void> {
  const { entry, orderId, storeId } = params;
  if (entry.kind !== "application" || !Number.isSafeInteger(entry.amountCents) || entry.amountCents <= 0) {
    throw new Error("La compensación a aplicar no es válida.");
  }
  await applyCreditTrusted({
    storeId,
    fromOrderId: entry.fromOrderId,
    toOrderId: orderId,
    amountCents: entry.amountCents,
    intentId: entry.id,
  });
}

/**
 * #189/#380: restitute the credit a CANCELLED order had consumed (PO decision
 * 2026-11-05), or the credit a to-be-deleted order consumed (deletion keeps
 * the origin's mirror honest). The write is the TRUSTED releaseCredit
 * callable: net by origin from this order's own ledger, capped per origin by
 * its REAL committed mirror (drift stays conservative — a release can never
 * drive `creditConsumedCents` negative), release entries appended as
 * evidence, revision bumps included. Idempotent: re-running after a
 * successful release finds net zero and writes nothing. The callable stamps
 * the authenticated operator; `by` is kept for call-site compatibility only.
 */
export async function releaseCustomerCreditTx(params: {
  orderId: string;
  storeId: string;
  by: string;
  /** "cancellation" (default): only a cancelled order restitutes — the PO
   * rule, checked against the fresh doc before calling. "deletion": the
   * order is about to be deleted; its consumed credit is restituted so the
   * origin's mirror never overstates consumption. */
  reason?: "cancellation" | "deletion";
}): Promise<number> {
  const { db } = getFirebase();
  const { orderId, storeId, reason = "cancellation" } = params;
  if (reason === "cancellation") {
    const snap = await getDoc(doc(db, "orders", orderId));
    if (!snap.exists()) return 0;
    const data = snap.data() as Record<string, unknown>;
    if ((data.storeId ?? "") !== storeId || data.orderStatus !== "cancelled") return 0;
  }
  const result = await releaseCreditTrusted({
    storeId,
    orderId,
    intentId: `${reason}_${orderId}`,
    idPrefix: "release_",
  });
  return result.released;
}

/**
 * #363: the order doc's CURRENT revision, or null when gone. The deletion flow
 * re-reads it after a credit release — the release bumps `revision` (fail-closed
 * for stale editors), and that own bump must not read as a foreign edit.
 */
export async function getOrderFreshRevision(orderId: string): Promise<number | null> {
  const { db } = getFirebase();
  const snap = await getDoc(doc(db, "orders", orderId));
  if (!snap.exists()) return null;
  const revision = snap.data().revision;
  return typeof revision === "number" && Number.isSafeInteger(revision) ? revision : null;
}

/** Release the canonical reservation and delete the matching revision atomically. */
export async function deleteOrderWithStockTx(
  _user: AppUser,
  orderId: string,
  expectedRevision: number
): Promise<StockAdjustment[] & { variantStock?: Array<{ productId: string; variants: ProductVariant[] }> }> {
  const { db } = getFirebase();
  const orderRef = doc(db, "orders", orderId);
  return runTransaction(db, async (tx) => {
    const snap = await tx.get(orderRef);
    if (!snap.exists()) return [];
    // #203: an order with a confirmed incident still holding quarantined
    // pieces cannot be deleted — the quarantine release lives on this ficha
    // (deleting it would orphan quantityQuarantined forever; review #212 F5).
    const orderIncidents = Array.isArray(snap.data().incidents) ? (snap.data().incidents as OrderIncident[]) : [];
    if (orderIncidents.some((incident) => {
      // repaired keeps the piece held (not released): it must still block.
      const quarantined = (incident.events ?? []).some((event) => event.kind === "confirmed")
        && !(incident.events ?? []).some((event) => event.kind === "provider_replacement" || event.kind === "returned_to_sale" || event.kind === "written_off");
      return quarantined;
    })) {
      throw new Error("El pedido tiene una incidencia con pieza retenida. Líbrala (autorizar venta, baja o reemplazo del proveedor) antes de borrar el pedido.");
    }
    const previous = migrateOrder({ ...snap.data(), id: orderId });
    if ((previous.revision ?? 0) !== expectedRevision) throw new StaleOrderError();
    // A zero accumulator can still have payments and offsetting adjustments.
    // Deleting the parent would orphan immutable evidence and retained stock.
    const data = snap.data();
    if (previous.installmentsReservedAt || "paymentsReceivedCents" in data || data.inheritedDepositMaterialized === true) {
      throw new OrderEvidenceDeletionError();
    }
    // #363 (menor): deliveries evidence must fail with the Spanish error here,
    // not with a raw PERMISSION_DENIED from the rules below. It runs BEFORE the
    // credit guard (#378 review H2): deliveries block deletion FOREVER, so
    // promising a credit-release path when deliveries also block would send
    // the operator to cancel an order for nothing.
    if (Array.isArray(data.deliveries) && data.deliveries.length > 0) {
      throw new OrderEvidenceDeletionError();
    }
    // #363: OUTSTANDING credit blocks deletion, judged on the FRESH doc (the
    // local state can lag an in-flight compensation and skip the pre-release).
    // Each side gets the exit that actually works (#378 review H2):
    // - creditApplied > 0 (this order USED her credit): cancelling THIS order
    //   restitutes it (releaseCustomerCreditTx reads this doc's own ledger).
    // - creditConsumed > 0 (this order BACKS credit a sister already applied):
    //   only restituting from THAT sister order clears this mirror — cancelling
    //   this one does nothing. A fully released order (both zero) deletes
    //   normally. Negative/corrupt accumulators clamp to 0 like the incident
    //   transactions do (rules still deny them).
    const applied = typeof data.creditAppliedCents === "number" && Number.isSafeInteger(data.creditAppliedCents)
      ? Math.max(0, data.creditAppliedCents) : 0;
    const consumed = typeof data.creditConsumedCents === "number" && Number.isSafeInteger(data.creditConsumedCents)
      ? Math.max(0, data.creditConsumedCents) : 0;
    if (applied > 0) {
      throw new Error("Este pedido usó saldo a favor de la clienta. Cancela el pedido para restituirlo y luego bórralo.");
    }
    if (consumed > 0) {
      throw new Error("Este pedido respalda un saldo a favor que otro pedido de la clienta ya usó. Restitúyelo desde ese otro pedido (cancelándolo) antes de borrar este.");
    }
    const cancelled = { ...previous, orderStatus: "cancelled" as const };
    const deltas = reservationDeltasForOrderChange(previous, cancelled);
    // #124: deleting releases COLOR shelves too — the same delta model, or
    // the exact-color pieces would never return to their shelf.
    const variantDeltas = variantReservationDeltasForOrderChange(previous, cancelled);
    // #461: cancelling returns each combination's still-pending pieces to
    // THEIR exact shelf.
    const combinationDeltas = combinationReservationDeltasForOrderChange(previous, cancelled);
    const canonical = new Map<string, number | undefined>();
    for (const productId of deltas.keys()) {
      const product = await tx.get(doc(db, "products", productId));
      if (product.exists() && product.data().storeId !== previous.storeId) throw new Error("El producto pertenece a otra tienda.");
      canonical.set(productId, product.exists() ? product.data().quantityOnHand as number | undefined : undefined);
    }
    const { updates } = applyRelativeDeltas(canonical, deltas);
    const at = new Date().toISOString();
    const variantWrites = new Map<string, ProductVariant[]>();
    const releases = new Map<string, number>();
    for (const vDelta of variantDeltas.values()) {
      const product = await tx.get(doc(db, "products", vDelta.productId));
      if (!product.exists()) continue;
      const data = product.data();
      if (data.storeId !== previous.storeId) throw new Error("El producto pertenece a otra tienda.");
      const variants = data.variants as Product["variants"];
      const variant = variants?.find((v) => v.id === vDelta.variantId);
      if (!variant) {
        // Vanished color: return the real pieces to the design-level shelf.
        releases.set(vDelta.productId, (releases.get(vDelta.productId) ?? 0) + vDelta.delta);
        continue;
      }
      // #461: a color that sells by size has no sellable color-level shelf.
      if (variantHasSizes(variant)) {
        vDelta.delta = routeColorLevelDelta({
          previous, next: cancelled, vDelta, combinationDeltas,
          productName: (data.name as string | undefined) ?? "Esta pieza",
        });
        if (vDelta.delta === 0) continue;
      }
      const working = (variantWrites.get(vDelta.productId) ?? variants!) as ProductVariant[];
      const nextVariants = applyVariantDelta({ variants: working }, vDelta.variantId, vDelta.delta, at);
      if (nextVariants) variantWrites.set(vDelta.productId, nextVariants);
    }
    for (const cDelta of combinationDeltas.values()) {
      const product = await tx.get(doc(db, "products", cDelta.productId));
      if (!product.exists()) continue;
      const data = product.data();
      if (data.storeId !== previous.storeId) throw new Error("El producto pertenece a otra tienda.");
      const variants = data.variants as Product["variants"];
      const variant = variants?.find((v) => v.id === cDelta.variantId);
      const size = variant?.sizes?.find((sz) => sz.id === cDelta.sizeId);
      if (!variant) {
        // Vanished color: the real pieces return to the design shelf.
        releases.set(cDelta.productId, (releases.get(cDelta.productId) ?? 0) + cDelta.delta);
        continue;
      }
      if (!size) {
        // Vanished talla, color still there: back to the color «sin talla» (visible).
        const working = (variantWrites.get(cDelta.productId) ?? variants!) as ProductVariant[];
        const nextVariants = applyVariantDelta({ variants: working }, cDelta.variantId, cDelta.delta, at);
        if (nextVariants) variantWrites.set(cDelta.productId, nextVariants);
        continue;
      }
      const working = (variantWrites.get(cDelta.productId) ?? variants!) as ProductVariant[];
      const nextSizes = applyCombinationDelta({ variants: working }, cDelta.variantId, cDelta.sizeId, cDelta.delta, at);
      if (nextSizes) variantWrites.set(cDelta.productId, nextSizes);
    }
    const finalUpdates = [...updates];
    for (const [productId, release] of releases) {
      const target = finalUpdates.find((u) => u.productId === productId);
      if (target) target.quantityOnHand += release;
      else {
        const releaseSnap = await tx.get(doc(db, "products", productId));
        const data = (releaseSnap.data() ?? {}) as Record<string, unknown>;
        const current = typeof data.quantityOnHand === "number" ? (data.quantityOnHand as number) : 0;
        finalUpdates.push({ productId, quantityOnHand: current + release });
      }
    }
    for (const update of finalUpdates) tx.update(doc(db, "products", update.productId), { quantityOnHand: update.quantityOnHand, updatedAt: at });
    for (const [productId, variants] of variantWrites) tx.update(doc(db, "products", productId), { variants, updatedAt: at });
    tx.delete(orderRef);
    const variantStock = [...variantWrites.entries()].map(([productId, variants]) => ({ productId, variants: variants as ProductVariant[] }));
    return Object.assign(finalUpdates, variantStock.length > 0 ? { variantStock } : {});
  });
}

// --- Public catalog projection (3-doc model) ---
//
// Anonymous visitors read THREE projection collections, each carrying ONLY
// public-safe fields (private data — cost, profit, notes, inventory, membership
// — is never written here, so the model is leak-proof by construction):
//
//   publicStores/{slug}    identity + storefront content + contact (1 read)
//   publicCatalogs/{slug}  active categories + lightweight product summaries
//                          powering the grid (1 read) — the storefront visit is
//                          these two reads total.
//   publicProducts/{storeId}__{productSlug}  full single-product detail (+1 read
//                          when a visitor opens a piece).
//
// Product doc ids encode store+slug so the public product route can resolve a
// piece without a scan, and so a rename never strands a public doc.

/** Thrown when a slug is already claimed by another store. */
export class SlugTakenError extends Error {
  constructor(public slug: string) {
    super(`El identificador "${slug}" ya está en uso.`);
    this.name = "SlugTakenError";
  }
}

/**
 * Atomically claim a slug for a store. Uses create-only semantics inside a
 * transaction: if `slugs/{slug}` already exists for a DIFFERENT store, the
 * claim fails with SlugTakenError. Same store re-claiming its own slug is a
 * no-op (idempotent).
 */
export async function claimSlug(slug: string, storeId: string): Promise<void> {
  const { db } = getFirebase();
  await runTransaction(db, async (tx) => {
    const ref = doc(db, "slugs", slug);
    const existing = await tx.get(ref);
    if (existing.exists()) {
      const owner = existing.data()?.storeId as string | undefined;
      if (owner && owner !== storeId) throw new SlugTakenError(slug);
      return; // same store already owns it
    }
    const uid = getFirebase().auth.currentUser?.uid;
    if (!uid) throw new Error("Debes iniciar sesión para reservar un identificador.");
    tx.set(ref, { storeId, ownerUid: uid, claimedAt: Date.now() });
  });
}

/** Release a slug reservation (on rename/delete). */
export async function releaseSlug(slug: string): Promise<void> {
  const { db } = getFirebase();
  await deleteDoc(doc(db, "slugs", slug)).catch(() => {});
}

/** receivePurchase already done — NOT an error (idempotency signal). */
export class PurchaseAlreadyReceived extends Error {
  constructor() {
    super("La compra ya fue recibida.");
  }
}

/**
 * Atomically receive a purchase into inventory: products get stock and the
 * selected cost policy; legacy is weighted, new journeys use acquisition cost.
 * The purchase gets status "received" + receivedAt — all in ONE
 * Firestore commit. Idempotency guards, checked INSIDE the transaction:
 *   - `receivedAt` already set → already received through the lifecycle
 *   - `status === undefined` → legacy purchase whose stock was applied on save
 * V1 does NOT apply sale-price edits here: a direct products write would skip
 * the public-catalog republish that upsertProduct performs, so prices stay
 * untouched (editable later from the product form).
 */
export async function receivePurchaseTx(purchaseId: string): Promise<ReturnType<typeof purchaseInventoryUpdates>> {
  const { db } = getFirebase();
  // Pre-validate OUTSIDE the transaction: errors thrown inside runTransaction
  // reach the caller with an emptied message on the emulator, so the UI toast
  // would lose the reason. The transaction re-validates canonically below.
  {
    const snap = await getDoc(doc(db, "purchases", purchaseId));
    if (!snap.exists()) throw new Error("No se encontró la compra.");
    const purchase = snap.data() as Purchase;
    if (purchase.receivedAt != null || purchase.status === undefined) throw new PurchaseAlreadyReceived();
    if (purchase.costingMethod === "latest_purchase" && recalcPurchaseStatus(purchase) !== "ready") {
      throw new Error("Revisa los productos y los totales de cada ticket antes de recibir.");
    }
    for (const supplierId of new Set((purchase.tickets ?? []).map((ticket) => ticket.supplierId).filter((id): id is string => !!id))) {
      let supplier;
      try { supplier = await getDoc(doc(db, "suppliers", supplierId)); }
      catch { throw new Error("No se pudo consultar uno de los proveedores de esta tienda."); }
      if (!supplier.exists() || supplier.data().storeId !== purchase.storeId) throw new Error("Uno de los proveedores no pertenece a esta tienda.");
    }
    for (const line of purchase.lines) {
      if (!line.productId) throw new Error("Hay líneas sin producto vinculado.");
      let pSnap;
      try {
        pSnap = await getDoc(doc(db, "products", line.productId));
      } catch {
        // Reading a MISSING doc fails the isMember(resource.data...) rule with
        // a raw evaluation error — indistinguishable from a denial, and for the
        // operator it means the same thing: the product isn't there.
        throw new Error(`No se encontró el producto de la línea "${line.name}".`);
      }
      if (!pSnap.exists()) throw new Error(`No se encontró el producto de la línea "${line.name}".`);
      if ((pSnap.data() as Product).storeId !== purchase.storeId) {
        throw new Error(`El producto de la línea "${line.name}" pertenece a otra tienda.`);
      }
    }
  }
  return runTransaction(db, async (tx) => {
    const purchaseRef = doc(db, "purchases", purchaseId);
    const snap = await tx.get(purchaseRef);
    if (!snap.exists()) throw new Error("No se encontró la compra.");
    const purchase = snap.data() as Purchase;
    if (purchase.receivedAt != null || purchase.status === undefined) {
      throw new PurchaseAlreadyReceived();
    }
    const at = new Date().toISOString();
    for (const supplierId of new Set((purchase.tickets ?? []).map((ticket) => ticket.supplierId).filter((id): id is string => !!id))) {
      const supplier = await tx.get(doc(db, "suppliers", supplierId));
      if (!supplier.exists() || supplier.data().storeId !== purchase.storeId) throw new Error("Uno de los proveedores no pertenece a esta tienda.");
    }
    const productRefs = new Map<string, ReturnType<typeof doc>>();
    const productDocs = new Map<string, Product>();
    for (const line of purchase.lines) {
      if (!line.productId) throw new Error("Hay líneas sin producto vinculado.");
      if (productRefs.has(line.productId)) continue;
      const ref = doc(db, "products", line.productId);
      productRefs.set(line.productId, ref);
      const snapP = await tx.get(ref);
      if (!snapP.exists()) throw new Error(`No se encontró el producto de la línea "${line.name}".`);
      // Entity writes omit the id field; use the canonical document identity
      // so applyPurchaseLines can match this product to its purchase lines.
      const product = { ...snapP.data(), id: snapP.id } as Product;
      if (product.storeId !== purchase.storeId) {
        throw new Error(`El producto de la línea "${line.name}" pertenece a otra tienda.`);
      }
      productDocs.set(line.productId, product);
    }
    const result = purchaseInventoryUpdates([...productDocs.values()], purchase);
    for (const [productId, update] of result.stockUpdates) {
      const previous = productDocs.get(productId);
      tx.update(productRefs.get(productId)!, {
        quantityOnHand: update.quantityOnHand,
        cost: update.cost,
        updatedAt: at,
        // #353 (UX review): a manual «Agotado» mark is stale when the shelf
        // was EMPTY and the reception restocks it — clear it in the SAME
        // commit so the public catalog stops showing sold out. A deliberate
        // pause (sold_out WITH stock) and every other availability choice
        // stand: mechanical work is removed, not human decisions.
        ...(update.quantityOnHand > 0
          && (previous?.quantityOnHand ?? 0) === 0
          && previous?.availability === "sold_out"
          ? { availability: "available" as const }
          : {}),
      });
    }
    // #124 (decisión 2): color lines adjust their own shelf and cost — one
    // commit with the rest of the reception, the variants array atomically
    // replacing the doc's (re-read canonically above).
    if (result.variantUpdates) {
      for (const [productId, update] of result.variantUpdates) {
        const previous = productDocs.get(productId);
        const total = totalStock({ variants: update.variants, quantityOnHand: 0 });
        // #372: totalStock returns NULL when no color tracks a shelf — for
        // the sold-out clearing decision that is the same "no pieces" as 0
        // (normalize like the product-level branch does with ?? 0). Without
        // this, a manual «Agotado» on an untracked-color design survived its
        // own restock and the public catalog kept showing sold out.
        const previousTotal = previous ? totalStock(previous) : null;
        tx.update(productRefs.get(productId)!, {
          variants: update.variants,
          updatedAt: at,
          ...((total ?? 0) > 0
            && (previousTotal ?? 0) === 0
            && previous?.availability === "sold_out"
            ? { availability: "available" as const }
            : {}),
        });
      }
    }
    tx.update(purchaseRef, {
      status: "received", receivedAt: at, updatedAt: at,
      ...(result.costAllocations ? { costAllocations: result.costAllocations } : {}),
    });
    return result;
  });
}

/**
 * Append ONE post-reception expense adjustment to a received journey purchase
 * (FER-02, #126). Append-only evidence: the update touches exactly
 * `saleCostAdjustments` + `updatedAt` — the fields the security rules allow on
 * received evidence. Sale categories get their exact per-piece allocation;
 * nothing here changes stock, product costs, tickets or the original
 * costAllocations. Returns the canonical updated purchase for app state.
 */
export async function appendPurchaseExpenseTx(
  purchaseId: string,
  expense: PurchaseExpense
): Promise<Purchase> {
  const { db } = getFirebase();
  const purchaseRef = doc(db, "purchases", purchaseId);
  const snap = await getDoc(purchaseRef);
  if (!snap.exists()) throw new Error("No se encontró la compra.");
  const purchase = snap.data() as Purchase;
  if (effectivePurchaseStatus(purchase) !== "received" || purchase.receivedAt == null) {
    throw new Error("Solo se pueden agregar gastos a compras ya recibidas.");
  }
  if (purchase.costingMethod !== "latest_purchase") {
    throw new Error("Esta compra no admite gastos posteriores a su recepción.");
  }
  const at = new Date().toISOString();
  // May throw a Spanish validation error (amount, identity) before any write.
  const entry = purchaseExpenseAdjustment({ ...purchase, id: snap.id }, expense, at);
  return runTransaction(db, async (tx) => {
    const txSnap = await tx.get(purchaseRef);
    if (!txSnap.exists()) throw new Error("No se encontró la compra.");
    const current = txSnap.data() as Purchase;
    if (effectivePurchaseStatus(current) !== "received" || current.costingMethod !== "latest_purchase") {
      throw new Error("Esta compra ya no admite gastos posteriores.");
    }
    const saleCostAdjustments = [...(current.saleCostAdjustments ?? []), entry];
    tx.update(purchaseRef, { saleCostAdjustments, updatedAt: at });
    // Canonical document for the in-memory state (entity writes omit the id).
    return { ...current, id: txSnap.id, saleCostAdjustments, updatedAt: at };
  });
}

/**
 * Bulk-create private draft products and save the purchase that links them in
 * ONE writeBatch (max 499 products + the purchase). Any failure leaves
 * everything untouched. No public projection is written (products are private
 * drafts; publishing is a later, explicit act).
 */
export async function createDraftProductsForPurchaseTx(
  products: Product[],
  purchase: Purchase
): Promise<void> {
  if (products.length > 499) {
    throw new Error("Son demasiados productos para un solo lote (máximo 499).");
  }
  const { db } = getFirebase();
  const batch = writeBatch(db);
  for (const product of products) {
    const { id, ...data } = product;
    batch.set(doc(db, "products", id), stripUndefined(data) as Record<string, unknown>, { merge: true });
  }
  const { id: purchaseId, ...purchaseData } = purchase;
  batch.set(doc(db, "purchases", purchaseId), stripUndefined(purchaseData) as Record<string, unknown>, { merge: true });
  await batch.commit();
}

/** Public product doc id: storeId + product slug (stable across renames). */
export function publicProductId(storeId: string, productSlug: string): string {
  return `${storeId}__${productSlug}`;
}

/** Primary gallery image URL (first isPrimary, else first image), for the grid. */
function primaryImage(product: Product): string | null {
  const imgs = product.images;
  if (imgs && imgs.length > 0) {
    const primary = imgs.find((i) => i.isPrimary) ?? imgs[0];
    return primary.url ?? null;
  }
  return product.imageUrl ?? null;
}

/** Coarse stock signal for the public catalog: NEVER an exact count. */
/** #461: one combination's PUBLIC signal — same coarse rules as a color's,
 * with the color's lowStockAt as the informative threshold. */
function sizePublicStockSignal(s: VariantSize, lowStockAt?: number): "agotado" | "pocas" | "disponible" {
  const qty = s.quantityOnHand;
  if (typeof qty !== "number") return "disponible";
  if (qty <= 0) return "agotado";
  if (typeof lowStockAt === "number" && qty <= lowStockAt) return "pocas";
  return "disponible";
}

/** #124: one color's PUBLIC signal — coarse like the design-level one
 * (never a count), derived from the variant's own shelf. #461: a color that
 * sells by size derives from ITS combinations (each one its own shelf). */
function variantPublicStockSignal(v: ProductVariant): "agotado" | "pocas" | "disponible" {
  if (variantHasSizes(v)) {
    if (v.sizes!.some((s) => typeof s.quantityOnHand !== "number")) return "disponible"; // untracked ≠ zero
    const sellable = v.sizes!.filter((s) => (s.quantityOnHand ?? 0) > 0);
    if (!sellable.length) return "agotado";
    if (sellable.every((s) => sizePublicStockSignal(s, v.lowStockAt) === "pocas")) return "pocas";
    return "disponible";
  }
  const qty = v.quantityOnHand;
  if (typeof qty !== "number") return "disponible";
  if (qty <= 0) return "agotado";
  if (typeof v.lowStockAt === "number" && qty <= v.lowStockAt) return "pocas";
  return "disponible";
}

/** #124: the public color list of a design — one product, N colors, each with
 * its photo; NEVER per-color counts or costs (same policy as the rest of the
 * projection). #461: colors that sell by size carry their public sizes too. */
function publicVariants(product: Product, pricing?: PublicPricingSource) {
  if (!isVariantProduct(product)) return undefined;
  return product.variants!.map((v) => ({
    id: v.id,
    color: v.color,
    imageUrl: v.photos?.find((photo) => photo.isPrimary)?.url ?? v.photos?.[0]?.url ?? null,
    stockSignal: variantPublicStockSignal(v),
    ...(pricing?.priceTiers
      ? (() => {
          const prices = Object.fromEntries(
            tiersForStore(pricing)
              .map((tier) => [tier.id, variantEffectivePrice(v, tier.id, product)] as const)
              .filter((entry): entry is readonly [string, number] => typeof entry[1] === "number")
          );
          return Object.keys(prices).length ? { prices } : {};
        })()
      : {}),
    ...(variantHasSizes(v)
      ? { sizes: v.sizes!.map((s) => ({ id: s.id, size: s.size, stockSignal: sizePublicStockSignal(s, v.lowStockAt) })) }
      : {}),
  }));
}

export function publicStockSignal(p: Product): "agotado" | "pocas" | "disponible" {
  // Each color is a separate shelf: a shortage cannot consume sellable
  // pieces of another color. Only this PUBLIC coarse signal uses the positive
  // shelves; canonical quantities and private shortage math stay untouched.
  // #461: a color's shelf is the per-combination sum when sizes exist
  // (variantStock) — the color's own quantityOnHand is derived and absent.
  const colors = isVariantProduct(p) ? p.variants! : undefined;
  if (colors?.some((v) => variantHasSizes(v)
    ? v.sizes!.some((size) => typeof size.quantityOnHand !== "number")
    : variantStock(v) === null)) return "disponible";
  const qty = colors
    ? colors.reduce((sum, v) => sum + (variantHasSizes(v)
      ? v.sizes!.reduce((sizeSum, size) => sizeSum + Math.max(0, size.quantityOnHand ?? 0), 0)
      : Math.max(0, variantStock(v) ?? 0)), 0)
    : p.quantityOnHand;
  if (typeof qty !== "number") return "disponible"; // on-demand / not tracked
  if (qty <= 0) return "agotado";
  if (typeof p.lowStockAt === "number" && qty <= p.lowStockAt) return "pocas";
  if (colors && colors.filter((v) => (variantStock(v) ?? 0) > 0).every((v) => variantPublicStockSignal(v) === "pocas")) return "pocas";
  return "disponible";
}

/** Prices per VISIBLE tier (owner decision 2026-08-29: the tier map is public;
 *  cost is not). Undefined for stores/projections without a tier map. */
function publicPricesByTier(
  product: Product,
  store?: Pick<Store, "priceTiers" | "defaultTierId">
): Record<string, number> | undefined {
  // No own tier map → no per-tier prices (review F3): tiersForStore's canonical
  // fallback must not leak a prices map for stores that declare none.
  if (!store?.priceTiers || !product.prices) return undefined;
  const prices: Record<string, number> = {};
  for (const t of tiersForStore(store)) {
    const values = product.variants?.length
      ? product.variants.map((variant) => variantEffectivePrice(variant, t.id, product))
      : [product.prices[t.id]];
    const available = values.filter((value): value is number => typeof value === "number" && Number.isFinite(value) && value > 0);
    if (available.length) prices[t.id] = Math.min(...available);
  }
  return Object.keys(prices).length ? prices : undefined;
}

type PublicPricingSource = Pick<Store, "priceTiers" | "defaultTierId"> & Partial<Pick<Store, "type">>;

/** Public storefront projection: identity + storefront content + contact + tiers. */
export function projectPublicStore(store: Store) {
  const sf = store.storefront;
  return {
    storeId: store.id,
    name: store.name,
    slug: store.slug,
    type: store.type,
    whatsappPhone: store.whatsappPhone ?? null,
    // Undefined-stripped and ""-deleted via the shared write shape: local
    // state can carry undefineds (setDoc rejects them outright) and a cleared
    // slot must end up ABSENT here too, exactly like the editor batch (#332).
    storefront: sf ? storefrontForWrite(sf, "replace") : null,
    // Visible tiers with their (informative) minimums; null for stores that
    // never set tiers so stale clients fall back to the single price.
    priceTiers: store.priceTiers
      ? tiersForStore(store).map((t) => ({
          id: t.id,
          label: t.label,
          order: t.order,
          ...(t.minPieces != null ? { minPieces: t.minPieces } : {}),
          ...(t.minAmount != null ? { minAmount: t.minAmount } : {}),
        }))
      : null,
    // Only stores with their own tier map advertise a default; legacy stores
    // keep null so clients fall back to the single resolved price.
    defaultTierId: store.priceTiers ? (defaultTier(store)?.id ?? null) : null,
  };
}

/**
 * Lightweight product summary for the grid (lives inside publicCatalogs). No
 * private fields. Exposes a SINGLE resolved `price` (the store's default tier
 * for inventory stores) — never the full tier map or private prices.
 */
export function projectPublicProductSummary(
  product: Product,
  storeSlug: string,
  pricing?: PublicPricingSource
) {
  const summary: Record<string, unknown> = {
    storeSlug,
    storeId: product.storeId,
    productSlug: product.slug ?? null,
    name: product.name,
    sku: product.sku ?? null, // public (Clave); the cart line needs it for the WhatsApp order
    publicDescription: product.publicDescription ?? null,
    imageUrl: primaryImage(product),
    images: [...(product.images ?? [])]
      .sort((a, b) => Number(b.isPrimary) - Number(a.isPrimary) || a.order - b.order)
      .slice(0, 5)
      .map(({ url, alt, width, height }) => ({ url, alt: alt ?? null, width: width ?? null, height: height ?? null })),
    availability: publicAvailabilityValue({ availability: product.availability, stockSignal: publicStockSignal(product) }, pricing?.type),
    finish: product.finish ?? null,
    isFeatured: product.isFeatured ?? false,
    isNew: product.isNew ?? false,
    canInquire: product.canInquire ?? false,
    categoryIds: product.categoryIds ?? [],
    sortOrder: product.sortOrder ?? 0,
    stockSignal: publicStockSignal(product),
  };
  const variants = publicVariants(product, pricing);
  if (variants) summary.variants = variants;
  const resolved = publicPrice(product, pricing?.defaultTierId);
  if (typeof resolved === "number") summary.price = resolved;
  const prices = publicPricesByTier(product, pricing);
  if (prices) summary.prices = prices;
  return summary;
}

/**
 * Full public product detail (publicProducts/{storeId}__{slug}). Includes the
 * gallery, material/finish/dimensions/care, categories, and price — never cost,
 * wholesale/reseller, notes, or inventory counts.
 */
export function projectPublicProductDetail(
  product: Product,
  storeSlug: string,
  categories: Category[],
  pricing?: PublicPricingSource
) {
  const named = (product.categoryIds ?? [])
    .map((id) => categories.find((c) => c.id === id))
    .filter((c): c is Category => !!c)
    .map((c) => ({ id: c.id, name: c.name, slug: c.slug }));

  const detail: Record<string, unknown> = {
    storeId: product.storeId,
    storeSlug,
    productSlug: product.slug ?? null,
    name: product.name,
    sku: product.sku ?? product.id,
    publicDescription: product.publicDescription ?? null,
    images: (product.images ?? []).map((i) => ({
      url: i.url,
      alt: i.alt ?? null,
      width: i.width ?? null,
      height: i.height ?? null,
      isPrimary: i.isPrimary,
    })),
    material: product.material ?? null,
    finish: product.finish ?? null,
    dimensions: product.dimensions ?? null,
    care: product.care ?? null,
    availability: publicAvailabilityValue({ availability: product.availability, stockSignal: publicStockSignal(product) }, pricing?.type),
    canInquire: product.canInquire ?? false,
    isFeatured: product.isFeatured ?? false,
    isNew: product.isNew ?? false,
    categories: named,
    stockSignal: publicStockSignal(product),
  };
  const variants = publicVariants(product, pricing);
  if (variants) detail.variants = variants;
  const resolved = publicPrice(product, pricing?.defaultTierId);
  if (typeof resolved === "number") detail.price = resolved;
  const prices = publicPricesByTier(product, pricing);
  if (prices) detail.prices = prices;
  return detail;
}

export function isPublished(p: Product): boolean {
  if (!p.slug) return false; // sin slug no hay doc público direccionable: card muerta
  return p.status ? p.status === "published" : p.isPublic;
}

/**
 * Rebuild the full public projection for one store: publicStores, publicCatalogs
 * (active categories + published product summaries), and a publicProducts detail
 * doc per published product. Prunes stale publicProducts no longer published.
 * Idempotent.
 */
/**
 * Pure builder for the publicCatalogs/{slug} doc: active categories + published
 * product summaries. Extracted from projectPublicForStore so the targeted
 * stock-signal republish (#229) reuses the exact same shape.
 */
export function buildPublicCatalogDoc(
  store: Store,
  products: Product[],
  categories: Category[]
): Record<string, unknown> {
  const published = products
    .filter((p) => p.storeId === store.id && isPublished(p))
    .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0));
  const activeCats = categories
    .filter((c) => c.storeId === store.id && c.active)
    .sort((a, b) => a.sortOrder - b.sortOrder)
    .map((c) => ({
      id: c.id,
      name: c.name,
      slug: c.slug,
      description: c.description ?? null,
      imageUrl: c.imageUrl ?? null,
      sortOrder: c.sortOrder,
    }));
  return {
    storeSlug: store.slug,
    storeId: store.id, // anonymous product route resolves the detail doc id from here
    categories: activeCats,
    products: published.map((p) => projectPublicProductSummary(p, store.slug, store)),
  };
}

/** Refresh a published document's availability without replacing its other fields. */
function publicStockPatch(current: Product, existing: Record<string, unknown>, storeType: Store["type"]): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  const stockSignal = publicStockSignal(current);
  if (stockSignal !== existing.stockSignal) patch.stockSignal = stockSignal;
  // #489: the public state follows stock in inventory stores; manual
  // availability remains authoritative only for on-demand stores.
  const availability = publicAvailabilityValue({ availability: current.availability, stockSignal }, storeType);
  if (availability !== existing.availability) patch.availability = availability;

  const signals = new Map((publicVariants(current) ?? []).map((variant) => [variant.id, variant]));
  if (signals.size && Array.isArray(existing.variants)) {
    const variants = existing.variants as Array<{ id: string; stockSignal?: string; sizes?: Array<{ id: string; stockSignal?: string }> }>;
    const next = variants.map((variant) => {
      const fresh = signals.get(variant.id);
      if (!fresh) return variant;
      let updated = variant;
      if (fresh.stockSignal !== variant.stockSignal) updated = { ...updated, stockSignal: fresh.stockSignal };
      // #461: a reception moves ONE combination's shelf — its public signal
      // refreshes in place with the same coarse policy (structural size edits
      // travel through the full republish, not this targeted patch).
      if (fresh.sizes?.length && Array.isArray(variant.sizes)) {
        const freshSizes = new Map(fresh.sizes.map((s) => [s.id, s.stockSignal]));
        const sizes = variant.sizes.map((s) => {
          const signal = freshSizes.get(s.id);
          return signal && signal !== s.stockSignal ? { ...s, stockSignal: signal } : s;
        });
        if (sizes.some((s, index) => s !== variant.sizes![index])) updated = { ...updated, sizes };
      }
      return updated;
    });
    if (next.some((variant, index) => variant !== variants[index])) patch.variants = next;
  }
  return patch;
}

/**
 * #353: keep the availability a concurrent writer (e.g. a reception on another
 * device) already published. Content fields come from the caller's list;
 * stockSignal and per-variant signals carry over from the live public summary
 * so a stale snapshot never regresses them.
 */
function preservePublicAvailability(
  next: Record<string, unknown>,
  prior: Record<string, unknown>,
  storeType?: Store["type"]
): Record<string, unknown> {
  const merged = { ...next };
  if (typeof prior.stockSignal === "string" && prior.stockSignal !== next.stockSignal) {
    merged.stockSignal = prior.stockSignal;
  }
  if (Array.isArray(next.variants) && Array.isArray(prior.variants)) {
    const priorSignals = new Map(
      (prior.variants as Array<{ id?: string; stockSignal?: string }>)
        .filter((v) => typeof v.id === "string" && typeof v.stockSignal === "string")
        .map((v) => [v.id as string, v.stockSignal as string])
    );
    // #461: prior per-combination signals are evidence the same way — a stale
    // snapshot must not regress a freshly published size signal either.
    const priorSizeSignals = new Map(
      (prior.variants as Array<{ id?: string; sizes?: Array<{ id?: string; stockSignal?: string }> }>)
        .filter((v) => typeof v.id === "string")
        .map((v) => [v.id as string, new Map((v.sizes ?? []).filter((s) => typeof s.id === "string" && typeof s.stockSignal === "string").map((s) => [s.id as string, s.stockSignal as string]))])
    );
    const variants = (next.variants as Array<Record<string, unknown>>).map((variant) => {
      if (typeof variant.id !== "string") return variant;
      let mergedVariant = priorSignals.has(variant.id) && priorSignals.get(variant.id) !== variant.stockSignal
        ? { ...variant, stockSignal: priorSignals.get(variant.id) }
        : variant;
      const priorSizes = priorSizeSignals.get(variant.id);
      if (priorSizes?.size && Array.isArray(variant.sizes)) {
        const sizes = (variant.sizes as Array<Record<string, unknown>>).map((size) =>
          typeof size.id === "string" && priorSizes.has(size.id) && priorSizes.get(size.id) !== size.stockSignal
            ? { ...size, stockSignal: priorSizes.get(size.id) }
            : size
        );
        if (sizes.some((size, index) => size !== (variant.sizes as unknown[])[index])) mergedVariant = { ...mergedVariant, sizes };
      }
      return mergedVariant;
    });
    if (variants.some((variant, index) => variant !== (next.variants as unknown[])[index])) merged.variants = variants;
  }
  // A legacy summary without a signal has no evidence that the caller's
  // stale quantity is current. Keep its manual fallback until a canonical read.
  if (storeType === "inventory_tiered" && typeof prior.stockSignal !== "string") {
    delete merged.stockSignal;
    merged.availability = prior.availability ?? "available";
    return merged;
  }
  // Normalize AFTER preserving the fresh signal, not from the stale input.
  if (storeType === "inventory_tiered" && typeof merged.stockSignal === "string") {
    const signal = publicAvailabilitySignal({ stockSignal: merged.stockSignal, variants: Array.isArray(merged.variants) ? merged.variants : undefined }, storeType);
    merged.stockSignal = signal;
    merged.availability = publicAvailabilityValue({ stockSignal: signal }, storeType);
  }
  return merged;
}

export async function republishStockSignals(
  store: Store,
  products: Product[],
  categories: Category[],
  changedProductIds: string[]
): Promise<void> {
  const { db } = getFirebase();
  const trace = (stage: string) => {
    if (import.meta.env.DEV && import.meta.env.VITE_FIREBASE_EMULATOR === "true") {
      console.info(`#488-PROJ-STAGE: ${stage} ts=${Date.now()}`);
    }
  };
  const changed = new Set(changedProductIds);
  const published = products.filter((p) => p.storeId === store.id && isPublished(p));
  const candidates = published.filter((p) => changed.has(p.id));
  // #353: selection must not depend on the caller's local cache. A changed
  // product missing from the in-memory list (stale client) is still repaired;
  // canonical Firestore decides its slug, publication and stock.
  const known = new Set(products.map((p) => p.id));
  const orphans = [...changed]
    .filter((id) => !known.has(id))
    .map((id) => ({ id, storeId: store.id }) as Product);
  const targets = [...candidates, ...orphans];
  if (!targets.length) return;
  trace(`detail-start targets=${targets.length}`);

  async function currentProduct(tx: Transaction, previous: Product): Promise<Product | null> {
    const snapshot = await tx.get(doc(db, "products", previous.id));
    if (!snapshot.exists()) return null;
    const current = { ...snapshot.data(), id: snapshot.id } as Product;
    // previous.slug is unset for orphan stubs: canonical decides the route.
    const slugOk = !previous.slug || current.slug === previous.slug;
    return current.storeId === store.id && slugOk && isPublished(current) ? current : null;
  }

  async function currentStore(tx: Transaction): Promise<Store | null> {
    const snapshot = await tx.get(doc(db, "stores", store.id));
    if (!snapshot.exists() || snapshot.data().slug !== store.slug) return null;
    return { ...snapshot.data(), id: snapshot.id } as Store;
  }

  // Keep detail transactions independent so a rejected legacy detail cannot
  // prevent another product's missing detail from being repaired.
  const details = await Promise.allSettled(targets.map((previous) =>
    runTransaction(db, async (tx) => {
      trace(`detail-tx-enter product=${previous.id}`);
      const current = await currentProduct(tx, previous);
      trace(`detail-product-read product=${previous.id} exists=${Boolean(current)}`);
      if (!current?.slug) return;

      const detailRef = doc(db, "publicProducts", publicProductId(store.id, current.slug));
      const detail = await tx.get(detailRef);
      trace(`detail-public-read product=${previous.id} exists=${detail.exists()}`);
      if (!detail.exists()) {
        const activeStore = await currentStore(tx);
        trace(`detail-store-read product=${previous.id} exists=${Boolean(activeStore)}`);
        if (activeStore) tx.set(detailRef, projectPublicProductDetail(current, activeStore.slug, categories, activeStore));
      } else {
        const patch = publicStockPatch(current, detail.data(), store.type);
        if (Object.keys(patch).length) tx.update(detailRef, patch);
      }
    })
  ));
  trace(`detail-settled statuses=${details.map((detail) => detail.status).join(",")}`);

  // Read the current catalog and changed stock in one transaction. A retry
  // must not rewind pricing, categories, or products from a newer publication.
  const catalogRef = doc(db, "publicCatalogs", store.slug);
  trace("catalog-start");
  await runTransaction(db, async (tx) => {
    const [activeStore, catalog] = await Promise.all([currentStore(tx), tx.get(catalogRef)]);
    trace(`catalog-base-read store=${Boolean(activeStore)} catalog=${catalog.exists()}`);
    if (!activeStore) return;
    const summaries = catalog.data()?.products as Array<Record<string, unknown>> | undefined;

    if (!Array.isArray(summaries)) {
      // candidates ⊆ published; orphans extend the rebuild set beyond memory.
      const rebuildFrom = [...published, ...orphans];
      const current = await Promise.all(rebuildFrom.map((previous) => currentProduct(tx, previous)));
      tx.set(catalogRef, buildPublicCatalogDoc(activeStore, current.filter((p): p is Product => p !== null), categories));
      return;
    }

    const current = await Promise.all(targets.map((previous) => currentProduct(tx, previous)));
    trace(`catalog-products-read count=${current.filter(Boolean).length}`);
    const currentBySlug = new Map(current.flatMap((product) => product?.slug ? [[product.slug, product] as const] : []));
    const present = new Set(summaries.map((summary) => summary.productSlug));
    const next = summaries.map((summary) => {
      const product = typeof summary.productSlug === "string" ? currentBySlug.get(summary.productSlug) : undefined;
      if (!product) return summary;
      const patch = publicStockPatch(product, summary, store.type);
      return Object.keys(patch).length ? { ...summary, ...patch } : summary;
    });
    current.forEach((product, index) => {
      if (product?.slug && !present.has(product.slug) && details[index].status === "fulfilled") {
        // Insert at its sortOrder position, not at the end: the public grid
        // renders the array as-is, and a repaired summary must not jump to the
        // last row until the next full rebuild (#353 review, MENOR 1).
        const summary = projectPublicProductSummary(product, activeStore.slug, activeStore) as Record<string, unknown>;
        const order = typeof summary.sortOrder === "number" ? summary.sortOrder : 0;
        let at = next.length;
        for (let i = next.length - 1; i >= 0; i--) {
          const previous = next[i] as Record<string, unknown>;
          const previousOrder = typeof previous.sortOrder === "number" ? previous.sortOrder : 0;
          if (previousOrder <= order) break;
          at = i;
        }
        next.splice(at, 0, summary);
      }
    });
    if (next.length !== summaries.length || next.some((summary, index) => summary !== summaries[index])) {
      tx.update(catalogRef, { products: next });
      trace(`catalog-update count=${next.length}`);
    }
  });
  trace("catalog-committed");

  const failed = details.find((detail) => detail.status === "rejected");
  if (failed) throw failed.reason;
}

export async function projectPublicForStore(
  store: Store,
  products: Product[],
  categories: Category[]
): Promise<void> {
  const { db } = getFirebase();

  // 0. #374 r2: the projection create rules demand the store's OWN slug
  // reservation. Claiming is idempotent (one extra read when it exists) and
  // repairs legacy stores that predate reservations; a slug taken by another
  // store fails closed here instead of half-publishing.
  await claimSlug(store.slug, store.id);

  // 1. Storefront (identity + content + contact). Write this first: contact
  // links depend on publicStores, and a later projection read must not leave
  // the phone stale if it fails or is denied.
  await setDoc(doc(db, "publicStores", store.slug), projectPublicStore(store));

  // 2-4. Catalog, per-product details and pruning in ONE transaction, all
  // projected from the CANONICAL product docs re-read inside it (#353): a full
  // republish from a stale in-memory snapshot must never regress availability
  // that a reception on another device already published. The in-memory list
  // only nominates candidates; canonical decides existence, route and stock.
  const published = products.filter((p) => p.storeId === store.id && isPublished(p));
  // Prune candidates are read BEFORE the transaction; inside it we only delete
  // docs we actually saw, so a concurrent publish created after the read
  // survives untouched.
  const staleSnap = await getDocs(
    query(collection(db, "publicProducts"), where("storeSlug", "==", store.slug))
  );
  const seenDetailIds = staleSnap.docs.map((d) => d.id);
  await runTransaction(db, async (tx) => {
    const snaps = await Promise.all(published.map((p) => tx.get(doc(db, "products", p.id))));
    const current = published
      .map((p, index) => {
        const snap = snaps[index];
        if (!snap.exists()) return null;
        const candidate = { ...snap.data(), id: p.id } as Product;
        // A canonical rename/unpublish since the snapshot must not resurrect
        // the remembered route; that product's own save republishes it.
        return candidate.storeId === store.id && candidate.slug === p.slug && isPublished(candidate)
          ? candidate
          : null;
      })
      .filter((p): p is Product => p !== null);

    tx.set(doc(db, "publicCatalogs", store.slug), buildPublicCatalogDoc(store, current, categories));

    const keepIds = new Set<string>();
    for (const p of current) {
      const id = publicProductId(store.id, p.slug!); // isPublished already guarantees a slug
      keepIds.add(id);
      tx.set(doc(db, "publicProducts", id), projectPublicProductDetail(p, store.slug, categories, store));
    }

    // Prune stale detail docs: any publicProducts/{storeId}__* not in keepIds.
    for (const id of seenDetailIds) {
      if (!keepIds.has(id)) tx.delete(doc(db, "publicProducts", id));
    }
  });
}

/** Remove a store's entire public projection (storefront + catalog + products + slug). */
export async function unprojectPublicForStore(store: Store): Promise<void> {
  const { db } = getFirebase();
  const writes: Promise<unknown>[] = [];
  // #375: swallowing already-deleted docs keeps the store-deletion retry
  // convergent (rules deny re-deleting a missing doc; the seal must still run).
  writes.push(deleteDoc(doc(db, "publicStores", store.slug)).catch(() => {}));
  writes.push(deleteDoc(doc(db, "publicCatalogs", store.slug)).catch(() => {}));
  writes.push(releaseSlug(store.slug));
  const snap = await getDocs(query(collection(db, "publicProducts"), where("storeSlug", "==", store.slug)));
  for (const d of snap.docs) writes.push(deleteDoc(d.ref).catch(() => {}));
  await Promise.all(writes);
}

/**
 * Upsert one product's public projection (detail doc + catalog summary). If the
 * product is not published, remove its detail doc and rebuild the catalog summary
 * so the grid drops it. Rebuilds the whole publicCatalogs doc because summaries
 * are a single array field — cheaper than arrayUnion/arrayRemove gymnastics at
 * this scale, and only runs on product save.
 */
export async function upsertPublicProduct(
  product: Product,
  storeSlug: string,
  allStoreProducts: Product[],
  categories: Category[],
  pricing?: PublicPricingSource
): Promise<void> {
  const { db } = getFirebase();
  const id = product.slug ? publicProductId(product.storeId, product.slug) : null;

  if (!isPublished(product)) {
    if (id) await deleteDoc(doc(db, "publicProducts", id)).catch(() => {});
  } else if (id) {
    // #353: project the detail from the CANONICAL product doc, re-read inside
    // a transaction. The caller's copy may be stale; canonical already holds
    // this save (persistEntity ran first) plus any fresher stock a concurrent
    // reception wrote on another device.
    await runTransaction(db, async (tx) => {
      const snap = await tx.get(doc(db, "products", product.id));
      if (!snap.exists()) return;
      const current = { ...snap.data(), id: snap.id } as Product;
      if (current.storeId !== product.storeId || current.slug !== product.slug || !isPublished(current)) return;
      tx.set(doc(db, "publicProducts", id), projectPublicProductDetail(current, storeSlug, categories, pricing));
    });
  }

  // Refresh the catalog summaries for this store.
  await rebuildPublicCatalog(storeSlug, product.storeId, allStoreProducts, pricing, [product.id]);
}

/** Remove one product's public detail doc by store + slug. Best-effort. */
export async function removePublicProductDoc(storeId: string, productSlug: string): Promise<void> {
  const { db } = getFirebase();
  await deleteDoc(doc(db, "publicProducts", publicProductId(storeId, productSlug))).catch(() => {});
}

/**
 * Rebuild ONLY the catalog summaries (no per-product detail writes), used after a
 * delete so the grid drops the removed piece without re-writing its detail doc.
 */
export async function rebuildPublicCatalog(
  storeSlug: string,
  storeId: string,
  products: Product[],
  pricing?: PublicPricingSource,
  touchedProductIds: string[] = []
): Promise<void> {
  const { db } = getFirebase();
  const published = products.filter((p) => p.storeId === storeId && isPublished(p));
  const touched = new Set(touchedProductIds);
  const catalogRef = doc(db, "publicCatalogs", storeSlug);
  // #353: availability (stockSignal, per-variant signals) must never regress to
  // a stale in-memory snapshot. Content comes from the caller's list; untouched
  // products carry their availability over from the live public catalog, and
  // touched products re-read their canonical doc inside the transaction —
  // canonical Firestore is the single source of truth.
  await runTransaction(db, async (tx) => {
    const catalogSnap = await tx.get(catalogRef);
    const prior = new Map<string, Record<string, unknown>>();
    const priorProducts = catalogSnap.data()?.products;
    if (Array.isArray(priorProducts)) {
      for (const summary of priorProducts) {
        if (summary && typeof summary.productSlug === "string") prior.set(summary.productSlug, summary);
      }
    }

    const canonical = new Map<string, Product>();
    for (const p of published) {
      if (!touched.has(p.id)) continue;
      const snap = await tx.get(doc(db, "products", p.id));
      if (!snap.exists()) continue;
      const current = { ...snap.data(), id: p.id } as Product;
      if (current.storeId !== storeId || !isPublished(current)) continue;
      canonical.set(p.id, current);
    }

    const next = published
      // A touched product deleted or unpublished concurrently is dropped, not
      // resurrected from the caller's snapshot.
      .filter((p) => !(touched.has(p.id) && !canonical.has(p.id)))
      .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0))
      .map((p) => {
        if (touched.has(p.id)) return projectPublicProductSummary(canonical.get(p.id)!, storeSlug, pricing);
        const summary = projectPublicProductSummary(p, storeSlug, pricing) as Record<string, unknown>;
        const existing = prior.get(p.slug!);
        return existing ? preservePublicAvailability(summary, existing, pricing?.type) : summary;
      });
    tx.set(catalogRef, { storeId, storeSlug, products: next }, { merge: true });
  });
}

// --- #461: assisted conversion of separated fichas into one design ----------

/** The shelf moved or the ficha vanished since the preview — nothing was
 * written; re-open the conversion on fresh data. */
export class ConversionStaleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConversionStaleError";
  }
}

/** Pending movements or structural problems — the conversion stops WHOLE and
 * names what to resolve. */
export class ConversionBlockedError extends Error {
  constructor(readonly reasons: string[]) {
    super(reasons.join(" "));
    this.name = "ConversionBlockedError";
  }
}

/**
 * #461: one transaction moves every origin's shelf onto its exact combination
 * in the main design and retires the origins from sale (archived + fusion
 * note). Blockers and freshness are re-verified against the FRESH store data
 * inside the transaction — a stale preview can never move pieces. Reads: main
 * + origins + candidate orders + purchases (incidents ride inside orders);
 * writes: the unified ficha, retired origins and affected order reservations.
 * The public side (origin links withdrawn,
 * unified ficha republished) is finished by convertProductVariants —
 * idempotently, so a retry after a failed publish never re-moves stock.
 */
export async function convertProductVariantsTx(params: {
  storeId: string;
  mainId: string;
  mappings: ConversionMapping[];
  allStoreProducts: Product[];
  allStorePointEntries?: PointEntry[];
  expected: Record<string, { physical?: number; quarantine: number }>;
}): Promise<ConversionResult> {
  const { db } = getFirebase();
  return runTransaction(db, async (tx) => {
    const mainSnap = await tx.get(doc(db, "products", params.mainId));
    if (!mainSnap.exists()) throw new ConversionStaleError("La ficha principal ya no existe; vuelve a abrir la conversión.");
    const freshMain = { ...mainSnap.data(), id: mainSnap.id } as Product;
    const freshSources: Product[] = [];
    for (const mapping of params.mappings) {
      const snap = await tx.get(doc(db, "products", mapping.productId));
      if (!snap.exists()) throw new ConversionStaleError("Una ficha origen ya no existe; vuelve a abrir la conversión.");
      freshSources.push({ ...snap.data(), id: snap.id } as Product);
    }
    // Freshness: the existence the preview showed must still be the existence now.
    for (const source of freshSources) {
      const seen = params.expected[source.id];
      if (!seen) continue;
      const physical = typeof source.quantityOnHand === "number" ? source.quantityOnHand : undefined;
      if (physical !== seen.physical || (source.quantityQuarantined ?? 0) !== seen.quarantine) {
        throw new ConversionStaleError(`${source.name} cambió de existencia desde la vista previa; revisa la conversión de nuevo.`);
      }
    }
    // Re-read the catalog entries that could hold a conflicting clave inside
    // this transaction, then give the preview the same store-wide view as the
    // operator saw. The prior preview checked these keys, but this transaction
    // used to omit `products` and could silently admit an existing collision.
    const sourceIds = new Set([params.mainId, ...params.mappings.map((mapping) => mapping.productId)]);
    const freshStoreProducts: Product[] = [freshMain, ...freshSources];
    for (const candidate of params.allStoreProducts) {
      if (candidate.storeId !== params.storeId || sourceIds.has(candidate.id)) continue;
      const snap = await tx.get(doc(db, "products", candidate.id));
      if (snap.exists()) {
        const current = { ...snap.data(), id: snap.id } as Product;
        if (current.storeId === params.storeId) freshStoreProducts.push(current);
      }
    }
    const freshPointEntries: PointEntry[] = [];
    for (const entry of params.allStorePointEntries ?? []) {
      if (entry.storeId !== params.storeId || !sourceIds.has(entry.productId) || entry.productId === params.mainId) continue;
      const snap = await tx.get(doc(db, "pointEntries", entry.id));
      if (snap.exists()) {
        const current = { ...snap.data(), id: snap.id } as PointEntry;
        if (current.storeId === params.storeId) freshPointEntries.push(current);
      }
    }
    // Find candidate reservations with a store query, then re-read each
    // affected order in the transaction before routing it. Purchases and
    // incidents remain blockers; order reservations have an explicit mapping.
    const ordersSnap = await getDocs(query(collection(db, "orders"), where("storeId", "==", params.storeId)));
    const purchasesSnap = await getDocs(query(collection(db, "purchases"), where("storeId", "==", params.storeId)));
    let orders = ordersSnap.docs.map((d) => ({ ...d.data(), id: d.id })) as Order[];
    const purchases = purchasesSnap.docs.map((d) => ({ ...d.data(), id: d.id })) as Purchase[];
    const initialPreview = buildConversionPreview(freshMain, freshSources, params.mappings, {
      orders, purchases, incidents: orders.flatMap((order) => order.incidents ?? []), products: freshStoreProducts, pointEntries: freshPointEntries,
    });
    const routeOrderIds = [...new Set(initialPreview.reservationRoutes.map((route) => route.orderId))];
    const freshRoutedOrders = new Map<string, Order>();
    for (const orderId of routeOrderIds) {
      const orderSnap = await tx.get(doc(db, "orders", orderId));
      if (!orderSnap.exists()) throw new ConversionStaleError("Un pedido con piezas comprometidas cambió desde la vista previa; vuelve a abrir la conversión.");
      freshRoutedOrders.set(orderId, migrateOrder({ ...orderSnap.data(), id: orderId }));
    }
    orders = orders.map((order) => freshRoutedOrders.get(order.id) ?? order);
    const preview = buildConversionPreview(freshMain, freshSources, params.mappings, {
      orders, purchases, incidents: orders.flatMap((order) => order.incidents ?? []), products: freshStoreProducts, pointEntries: freshPointEntries,
    });
    if (!preview.canConvert) throw new ConversionBlockedError(preview.blockers);

    const result = applyConversion(freshMain, freshSources, params.mappings);
    const routedOrderIds = new Set(preview.reservationRoutes.map((route) => route.orderId));
    if (routedOrderIds.size + result.sources.length + 1 > 500) {
      throw new ConversionBlockedError([
        "La conversión excede el límite técnico de 500 documentos por operación debido a sus pedidos activos. Divide el trabajo con una ruta segura antes de continuar.",
      ]);
    }
    for (const orderId of routedOrderIds) {
      const order = freshRoutedOrders.get(orderId);
      if (!order) throw new ConversionStaleError("Un pedido con piezas comprometidas cambió desde la vista previa; vuelve a abrir la conversión.");
      const routed = routeReservationsForConversion(order, result.main, params.mappings);
      const { id, ...data } = routed;
      tx.update(doc(db, "orders", id), stripUndefined({
        items: data.items,
        ...(data.deliveries ? { deliveries: data.deliveries } : {}),
        revision: data.revision,
        updatedAt: data.updatedAt,
      }) as Record<string, unknown>);
    }
    const { id: mainId, ...mainData } = result.main;
    tx.set(doc(db, "products", mainId), stripUndefined(mainData) as Record<string, unknown>, { merge: true });
    for (const source of result.sources) {
      const { id, ...data } = source;
      const clean = stripUndefined(data) as Record<string, unknown>;
      // The tracked shelf moved to the unified ficha — none stays here (an
      // untracked origin keeps its untracked state, never zero).
      clean.quantityOnHand = typeof source.quantityOnHand === "number" ? 0 : deleteField();
      tx.set(doc(db, "products", id), clean, { merge: true });
    }
    return result;
  });
}

/**
 * #461 wrapper: transaction + public side. The public withdrawal of the
 * absorbed fichas' links and the republication of the unified one are
 * idempotent — after a failed publish, RETRYING finishes them without
 * re-running the stock transaction (already-merged origins are detected and
 * skipped). No silent partial states: a failure here leaves the inventory
 * correct and names exactly what remains to finish.
 */
export async function convertProductVariants(params: {
  store: Pick<Store, "id" | "slug"> & PublicPricingSource;
  categories: Category[];
  allStoreProducts: Product[];
  allStorePointEntries?: PointEntry[];
  mainId: string;
  mappings: ConversionMapping[];
  expected: Record<string, { physical?: number; quarantine: number }>;
}): Promise<ConversionResult> {
  const { db } = getFirebase();
  // Retry detection: read the origins fresh.
  const originSnaps = await Promise.all(params.mappings.map((m) => getDoc(doc(db, "products", m.productId))));
  const origins = originSnaps.map((snap) => (snap.exists() ? ({ ...snap.data(), id: snap.id } as Product) : null));
  const allMerged = origins.every((o) => o?.mergedInto);
  let result: ConversionResult;
  let freshMain: Product;
  if (allMerged) {
    // Stock already moved (a previous run committed the transaction): finish
    // the public side only — never move pieces twice.
    const mainSnap = await getDoc(doc(db, "products", params.mainId));
    if (!mainSnap.exists()) throw new ConversionStaleError("La ficha principal ya no existe.");
    freshMain = { ...mainSnap.data(), id: mainSnap.id } as Product;
    result = { main: freshMain, sources: origins.filter((o): o is Product => !!o) };
  } else {
    if (origins.some((o) => o?.mergedInto)) {
      throw new ConversionStaleError("La conversión quedó a medias (algunas fichas ya están fusionadas). Vuelve a abrir la conversión desde la ficha principal.");
    }
    result = await convertProductVariantsTx({
      storeId: params.store.id,
      mainId: params.mainId,
      mappings: params.mappings,
      allStoreProducts: params.allStoreProducts,
      allStorePointEntries: params.allStorePointEntries,
      expected: params.expected,
    });
    const mainSnap = await getDoc(doc(db, "products", params.mainId));
    freshMain = mainSnap.exists() ? ({ ...mainSnap.data(), id: mainSnap.id } as Product) : result.main;
  }
  // Public side — idempotent: delete is a no-op when the doc is gone.
  const mergedById = new Map(result.sources.map((s) => [s.id, s]));
  const nextProducts = params.allStoreProducts.map((p) => (p.id === freshMain.id ? freshMain : mergedById.get(p.id) ?? p));
  try {
    for (const source of result.sources) {
      if (source.slug) await removePublicProductDoc(source.storeId, source.slug);
    }
    await upsertPublicProduct(freshMain, params.store.slug, nextProducts, params.categories, params.store);
  } catch {
    // The inventory side is already committed and stays right. Name the one
    // step left instead of surfacing a raw error that invites unifying again
    // (review 23-nov: the sheet no longer offers the merged origins).
    throw new ConversionStaleError(
      "Las fichas quedaron unificadas, pero el catálogo público no se actualizó. En Tienda → configuración, «Republicar catálogo» termina el paso (solo la dueña o la administración pueden hacerlo); no hace falta volver a unificar estas fichas."
    );
  }
  return { ...result, main: freshMain };
}

/**
 * #203: open an incident on an order — appends the incident (with its
 * `opened` event) atomically. No inventory effect yet: the piece is still
 * with the clienta. Idempotent by incident id.
 */
export async function openIncidentTx(params: {
  orderId: string;
  storeId: string;
  incident: OrderIncident;
}): Promise<Order> {
  const { db } = getFirebase();
  const { orderId, storeId, incident } = params;
  const orderRef = doc(db, "orders", orderId);
  return runTransaction(db, async (tx) => {
    const snap = await tx.get(orderRef);
    if (!snap.exists()) throw new Error("No se encontró el pedido.");
    const data = snap.data() as Record<string, unknown>;
    if ((data.storeId ?? "") !== storeId) throw new Error("El pedido pertenece a otra tienda.");
    if (data.orderStatus === "cancelled") throw new Error("Un pedido cancelado no admite incidencias.");
    const incidents = Array.isArray(data.incidents) ? [...(data.incidents as OrderIncident[])] : [];
    if (incidents.some((existing) => existing.id === incident.id)) return migrateOrder({ ...data, id: orderId });
    if (!incident.events?.some((event) => event.kind === "opened")) {
      throw new Error("La incidencia debe abrirse con su evento de registro.");
    }
    incidents.push(incident);
    const updatedAt = new Date().toISOString();
    tx.update(orderRef, { incidents: stripUndefined(incidents), updatedAt });
    return migrateOrder({ ...data, id: orderId, incidents, updatedAt });
  });
}

/**
 * #203: append ONE event to an incident and apply its effects atomically.
 * Validity is derived from the FRESH order document (the incident's own
 * history), so a repeated or out-of-order action aborts instead of inventing
 * state. Inventory effects, when the event has them, land in the SAME commit:
 * - confirmed: the damaged piece enters quarantine (not sellable) and the
 *   replacement leaves stock at its real cost (shortage aborts the event).
 * - repaired / provider_replacement / returned_to_sale: quarantine → sellable.
 * - written_off: the piece leaves quarantine (identifiable loss, no cash).
 * - refund_executed / provider_compensation: evidence only (money and its
 *   valuation belong to #123/#128-#129, never duplicated here).
 * - closed_no_change (#560): evidence only (mandatory motive) — the clienta
 *   backed out before any fact; rejected once anything was executed.
 * `resolution`/`replacement` ride along ONLY for resolution_agreed.
 */
export async function applyIncidentEventTx(params: {
  orderId: string;
  storeId: string;
  incidentId: string;
  event: OrderIncidentEvent;
  resolution?: OrderIncident["resolution"];
  replacement?: OrderIncident["replacement"];
}): Promise<{ order: Order; changedProductIds: string[] }> {
  const { db } = getFirebase();
  const { orderId, storeId, incidentId, event, resolution, replacement } = params;
  const orderRef = doc(db, "orders", orderId);
  const result = await runTransaction(db, async (tx) => {
    const snap = await tx.get(orderRef);
    if (!snap.exists()) throw new Error("No se encontró el pedido.");
    const data = snap.data() as Record<string, unknown>;
    if ((data.storeId ?? "") !== storeId) throw new Error("El pedido pertenece a otra tienda.");
    const incidents = Array.isArray(data.incidents) ? (data.incidents as OrderIncident[]) : [];
    const index = incidents.findIndex((existing) => existing.id === incidentId);
    if (index < 0) throw new Error("No se encontró la incidencia.");
    if (incidents.some((existing) => existing.events?.some((saved) => saved.id === event.id))) {
      return { order: migrateOrder({ ...data, id: orderId }), changedProductIds: [] }; // idempotent retry
    }
    const incident = incidents[index];
    const state = incidentState(incident);
    const quantity = Math.max(1, Math.round(incident.quantity || 1));
    // ── Validity from derived state (fail closed on nonsense sequences). ──
    const kind = event.kind;
    // #560: a closed-without-change incident is history — no further actions.
    if (state.closedNoChange && kind !== "closed_no_change") {
      throw new Error("Esta incidencia está cerrada sin cambio y no admite más acciones.");
    }
    if (kind === "closed_no_change") {
      if (state.closedNoChange) {
        throw new Error("Esta incidencia ya está cerrada sin cambio.");
      }
      // Only a NOTHING-happened incident may close this way: any executed
      // fact (piece received, replacement delivered, refund handed back)
      // keeps its protections and its own flow.
      if (state.confirmed) {
        throw new Error("Esta incidencia ya tiene hechos ejecutados (recepción de la pieza, reemplazo o reembolso). No se puede cerrar sin cambio.");
      }
      if (!String(event.detail?.reason ?? "").trim()) {
        throw new Error("Escribe el motivo del cierre: la clienta desistió del cambio antes de que ocurriera algo.");
      }
    }
    if (kind === "resolution_agreed" && state.resolution && !state.confirmed) {
      // Review 23-nov (#461): an agreement that gets superseded leaves the
      // terms it replaced on the new event — the history keeps what was
      // agreed before. Runs before the re-agreement validation below so the
      // superseded evidence rides the event that survives it.
      const superseded = incident.replacement;
      event.detail = {
        ...(event.detail ?? {}),
        supersededResolution: state.resolution.kind,
        ...(superseded
          ? {
              supersededReplacementPriceCents: superseded.unitPriceCents,
              supersededReplacementChargeDifference: superseded.chargeDifference ? 1 : 0,
              ...(superseded.productId ? { supersededReplacementProductId: superseded.productId } : {}),
              ...(superseded.variantId ? { supersededReplacementColorId: superseded.variantId } : {}),
              ...(superseded.variantSizeId ? { supersededReplacementSizeId: superseded.variantSizeId } : {}),
            }
          : {}),
      };
    }
    if (kind === "resolution_agreed" && (state.resolution || !state.opened)) {
      // #461 (review 23-nov): a solution that can no longer be handed over —
      // the ficha changed after it was agreed — may be agreed again, read from
      // the FRESH product doc. A solution that can is append-only, as always.
      let stuck = false;
      if (state.opened && state.resolution && !state.confirmed) {
        const target = incident.resolution?.kind === "wait_restock"
          ? { productId: incident.productId }
          : { productId: incident.replacement?.productId };
        if (target?.productId) {
          const targetSnap = await tx.get(doc(db, "products", target.productId));
          stuck = agreedSolutionStuckReason(incident, targetSnap.exists() ? [{ ...targetSnap.data(), id: targetSnap.id } as Product] : []) !== null;
        } else {
          stuck = agreedSolutionStuckReason(incident, []) !== null;
        }
      }
      if (!state.opened || !stuck) throw new Error("Esta incidencia ya tiene una resolución acordada.");
    }
    // #203 r2: the AUTHORITATIVE money reconciliation happens HERE, against
    // the fresh order doc — the UI's numbers are only an estimate. The stored
    // resolution carries the sale adjustment (piece/difference at historical
    // price) and the reconciled refund obligation; refunds already committed
    // by other incidents reduce this one, so the same balance is never
    // committed twice.
    if (kind === "resolution_agreed" && resolution) {
      // F1 (r3 review): the HISTORICAL unit price is persisted on EVERY
      // resolution — sibling adjustments (upgrades included) must enter every
      // reconciliation, and orderMoney already prefers this field.
      resolution.saleAdjustmentUnitCents = incident.originalUnitPriceCents;
    }
    const needsDestination = kind === "resolution_agreed"
      && (resolution?.kind === "refund"
        || (resolution?.kind === "replacement_with_difference"
          && (replacement?.chargeDifference ?? false)
          && (replacement?.unitPriceCents ?? 0) < incident.originalUnitPriceCents));
    if (needsDestination) {
      // The clienta's explicit choice is REQUIRED server-side (r3): a refund
      // or a charged difference in her favor never defaults silently. An
      // ABSORBED difference moves no money to her — no destination needed.
      if (resolution?.destination !== "refund_pending" && resolution?.destination !== "credit_accepted") {
        throw new Error("Elige con la clienta el destino del importe: reembolso pendiente o crédito para sus pedidos.");
      }
      const destination = resolution.destination;
      const draft = { ...incident, resolution: { ...resolution, kind: resolution.kind }, ...(replacement ? { replacement } : {}) };
      const money = reconcileIncidentMoney(migrateOrder({ ...data, id: orderId }), draft);
      // Both operations carry the HISTORICAL unit price; how it enters the
      // sale adjustment depends on the kind (orderMoney decides).
      resolution.saleAdjustmentUnitCents = incident.originalUnitPriceCents;
      resolution.refundOwedCents = money.refundOwedCents(destination);
      resolution.destination = destination;
    }
    // #212 F2 defense in depth: a replacement resolution MUST name the real
    // piece leaving stock — no stock-less defaults, no invented costs.
    if (kind === "resolution_agreed" && (resolution?.kind === "replacement_equivalent" || resolution?.kind === "replacement_with_difference")
      && !replacement?.productId) {
      throw new Error("Elige la pieza que entregas como reemplazo.");
    }
    if (kind === "confirmed" && (!state.resolution || state.confirmed)) {
      throw new Error("Confirma la resolución con la clienta antes de registrar recepción y entrega.");
    }
    if (kind === "repaired" && !state.confirmed) {
      throw new Error("Confirma la recepción de la pieza antes de repararla.");
    }
    if (["provider_replacement", "returned_to_sale", "written_off"].includes(kind)
      && state.pieceLocation !== "quarantined" && state.pieceLocation !== "repaired_held") {
      throw new Error("La pieza no está en cuarentena; registra primero su recepción.");
    }
    if (kind === "refund_executed") {
      if (!state.confirmed) throw new Error("Confirma la recepción de la pieza y entrega del reembolso antes de liquidarlo.");
      // Committed GROSS (never the pending remainder — returned is subtracted
      // exactly once below). Legacy transition: unit price × quantity.
      const owed = typeof incident.resolution?.refundOwedCents === "number"
        ? Math.max(0, incident.resolution.refundOwedCents)
        : (typeof incident.resolution?.refundUnitPriceCents === "number" && incident.resolution.refundUnitPriceCents > 0
          ? incident.resolution.refundUnitPriceCents * Math.max(1, Math.round(incident.quantity || 1))
          : 0);
      const returned = incidentsReturnedCentsOf(incident);
      const amount = typeof event.detail?.refundExecutedCents === "number" ? event.detail.refundExecutedCents : 0;
      if (amount <= 0) throw new Error("El importe devuelto debe ser mayor que cero.");
      if (amount > owed - returned) {
        throw new Error(`Solo quedan ${Math.max(0, owed - returned) / 100} pesos por devolver de este reembolso.`);
      }
    }
    if (kind === "provider_compensation" && !state.confirmed) {
      throw new Error("Confirma la incidencia antes de registrar al proveedor.");
    }
    if (kind === "provider_compensation" && (incident.events ?? []).some((saved) => saved.kind === "provider_compensation")) {
      throw new Error("La compensación del proveedor ya está registrada en esta incidencia.");
    }
    // #203 r2-criterio 1 / #380: at confirm, the applied credit that covered
    // the reconciled value is restituted to its origins AFTER this commit,
    // through the TRUSTED releaseCredit callable (the rules deny client
    // writes to the credit fields). See restituteIncidentCredit below — the
    // release is idempotent per event id and self-heals on retry.

    // ── Inventory effects (same commit; shortages abort the whole event).
    // Firestore requires EVERY read before ANY write: both product reads
    // happen first, then both writes.
    // #364: a piece of a design sold per color moves ITS COLOR's shelf
    // (variants[].quantityOnHand). The design-level quantityOnHand is dead for
    // those designs — writing it there makes pieces invisible (panel, alerts,
    // public catalog). Fail closed when a color is missing: never guess one.
    const changedProductIds: string[] = [];
    const quarantineProduct = incident.productId ? doc(db, "products", incident.productId) : null;
    if (kind === "confirmed") {
      // The PERSISTED resolution/replacement drive the confirm (parameters
      // only ride along with resolution_agreed) — the fresh doc is the truth
      // (review #212 F9: doc-first, never the incoming parameter).
      const agreed = incident.resolution ?? resolution;
      const target = agreed && agreed.kind !== "refund"
        ? (incident.replacement ?? replacement)
        : undefined;
      // #212 F4: wait_restock hands the restocked piece over at confirm — the
      // SAME piece leaves stock at its real stored cost, shortage included.
      // #364: the SAME COLOR when the incident is on a color line.
      // #461: the restocked piece is the incident's exact combination.
      const effectiveTarget = agreed?.kind === "wait_restock"
        ? (target ?? {
            productId: incident.productId, productName: incident.productName,
            unitPriceCents: incident.originalUnitPriceCents, unitCostCents: 0, chargeDifference: false,
            ...(incident.variantId ? { variantId: incident.variantId } : {}),
            ...(incident.variantSizeId ? { variantSizeId: incident.variantSizeId } : {}),
          })
        : target;
      if (quarantineProduct) {
        const productSnap = await tx.get(quarantineProduct);
        if (productSnap.exists() && (productSnap.data().storeId ?? "") !== storeId) {
          throw new Error("El producto pertenece a otra tienda.");
        }
      }
      let replacementRef: ReturnType<typeof doc> | null = null;
      let replacementVariants: Product["variants"] | null = null;
      if (effectiveTarget?.productId) {
        replacementRef = doc(db, "products", effectiveTarget.productId);
        const replacementSnap = await tx.get(replacementRef);
        if (!replacementSnap.exists()) throw new Error("No se encontró el producto de reemplazo.");
        if ((replacementSnap.data().storeId ?? "") !== storeId) throw new Error("El reemplazo pertenece a otra tienda.");
        const replacementData = replacementSnap.data() as Record<string, unknown>;
        const variants = replacementData.variants as Product["variants"];
        if (isVariantProduct({ variants })) {
          const variantId = effectiveTarget.variantId ?? (agreed?.kind === "wait_restock" ? incident.variantId : undefined);
          const variant = variants?.find((v) => v.id === variantId);
          if (!variantId || !variant) {
            // Legacy incident (agreed before colors) or a vanished color —
            // actionable error, no movement, never another color.
            throw new Error("El reemplazo se vende por color y esta resolución no dice cuál. Ajusta la existencia del color desde el catálogo y registra esta entrega manualmente.");
          }
          // #461: a color that sells by size hands over ONE combination — the
          // talla is required (never guessed) and the shelf it leaves is its own.
          const sizeId = effectiveTarget.variantSizeId ?? (agreed?.kind === "wait_restock" ? incident.variantSizeId : undefined);
          const sellsBySize = variantHasSizes(variant);
          if (sellsBySize && !sizeId) {
            throw new Error(
              `Esta solución se acordó sin talla y el color ${variant.color} ahora se vende por talla: no se puede confirmar así. Vuelve a acordar la solución eligiendo la talla que entregas.`
            );
          }
          if (!sellsBySize && sizeId) {
            throw new Error("Esa talla ya no se vende en ese color; revisa la incidencia.");
          }
          let nextVariants: Product["variants"] | null;
          if (sizeId) {
            const size = variant.sizes?.find((candidate) => candidate.id === sizeId);
            if (!size) throw new Error(`La talla elegida ya no existe en el color ${variant.color}.`);
            const onHand = typeof size.quantityOnHand === "number" ? size.quantityOnHand : 0;
            if (onHand < quantity) {
              throw new Error(`Solo hay ${onHand} pieza(s) disponible(s) de la talla ${size.size} del color ${variant.color}.`);
            }
            nextVariants = applyCombinationDelta({ variants }, variant.id, sizeId, -quantity, event.at);
          } else {
            const onHand = typeof variant.quantityOnHand === "number" ? variant.quantityOnHand : 0;
            if (onHand < quantity) throw new Error(`Solo hay ${onHand} pieza(s) disponible(s) del color ${variant.color}.`);
            nextVariants = applyVariantDelta({ variants }, variant.id, -quantity, event.at);
          }
          if (!nextVariants) throw new Error("El color del reemplazo ya no existe en este diseño.");
          replacementVariants = nextVariants;
        } else {
          if (effectiveTarget.variantId) throw new Error("Esa pieza ya no se vende por color; revisa el pedido.");
          const onHand = typeof replacementData.quantityOnHand === "number" ? replacementData.quantityOnHand : 0;
          if (onHand < quantity) throw new Error(`Solo hay ${onHand} pieza(s) disponible(s) del reemplazo.`);
        }
      }
      if (quarantineProduct) {
        tx.update(quarantineProduct, { quantityQuarantined: increment(quantity), updatedAt: event.at });
      }
      if (replacementRef && replacementVariants) {
        tx.update(replacementRef, { variants: replacementVariants, updatedAt: event.at });
        changedProductIds.push(effectiveTarget!.productId!);
      } else if (replacementRef) {
        tx.update(replacementRef, { quantityOnHand: increment(-quantity), updatedAt: event.at });
        changedProductIds.push(effectiveTarget!.productId!);
      }
    }
    // #203 r2: repairing does NOT release the piece — it stays in quarantine
    // until Fer explicitly authorizes the return to sale (or writes it off).
    // #364: the sellable return lands on the COLOR's shelf when the design
    // sells per color (or the incident names one) — the design-level shelf is
    // invisible there. A vanished/unresolvable color aborts with an
    // actionable error: never another color, never a silent design-level +1.
    if ((kind === "provider_replacement" || kind === "returned_to_sale") && quarantineProduct) {
      const productSnap = await tx.get(quarantineProduct);
      const data = (productSnap.exists() ? productSnap.data() : {}) as Record<string, unknown>;
      const variants = data.variants as Product["variants"];
      // #461: a piece sold with talla returns to ITS combination; one sold
      // without talla on a color that now sells by size returns «sin talla» to
      // the color (the ficha asks to distribute it) — never an invented talla.
      const nextVariants = incident.variantSizeId
        ? applyCombinationDelta({ variants }, incident.variantId!, incident.variantSizeId, quantity, event.at)
        : incident.variantId
          ? applyVariantDelta({ variants }, incident.variantId, quantity, event.at)
          : null;
      if (incident.variantId || isVariantProduct({ variants })) {
        if (!nextVariants) {
          throw new Error(
            incident.variantSizeId
              ? `La talla ${incident.variantSize ?? "registrada"} del color ${incident.variantColor ?? "registrado"} ya no existe en este diseño. No se puede devolver la pieza a la venta automáticamente: ajusta la existencia de la talla desde el catálogo y da de baja la pieza aquí.`
              : `El diseño se vende por color y ${incident.variantId ? `el color ${incident.variantColor ?? "registrado"} ya no existe` : "esta incidencia no tiene color"}. No se puede devolver la pieza a la venta automáticamente: ajusta la existencia del color desde el catálogo y da de baja la pieza aquí.`
          );
        }
        tx.update(quarantineProduct, { variants: nextVariants, quantityQuarantined: increment(-quantity), updatedAt: event.at });
      } else {
        tx.update(quarantineProduct, { quantityQuarantined: increment(-quantity), quantityOnHand: increment(quantity), updatedAt: event.at });
      }
      changedProductIds.push(incident.productId!);
    }
    if (kind === "written_off" && quarantineProduct) {
      tx.update(quarantineProduct, { quantityQuarantined: increment(-quantity), updatedAt: event.at });
    }
    // #203 r2: an executed refund at confirm can never exceed the committed
    // obligation (authoritative, recomputed above at agreement time).
    if (kind === "confirmed" && typeof event.detail?.refundExecutedCents === "number") {
      if (!Number.isSafeInteger(event.detail.refundExecutedCents) || event.detail.refundExecutedCents < 0) {
        throw new Error("El importe devuelto no es válido.");
      }
      const owed = typeof incident.resolution?.refundOwedCents === "number"
        ? Math.max(0, incident.resolution.refundOwedCents)
        : (typeof incident.resolution?.refundUnitPriceCents === "number" && incident.resolution.refundUnitPriceCents > 0
          ? incident.resolution.refundUnitPriceCents * Math.max(1, Math.round(incident.quantity || 1))
          : 0);
      if (event.detail.refundExecutedCents > owed) {
        throw new Error(`El reembolso comprometido es de ${owed / 100} pesos; no se puede devolver más.`);
      }
    }

    // #380 QA r3 (MAYOR-1): FREEZE the restitution obligation into the confirm
    // event itself. Recomputing it later reads a creditAppliedCents the
    // callable already decremented, so a retry after a partial release
    // under-counted (releasing obligation−2·partial and then "succeeding"
    // with the clienta short). The frozen figure is what the callable is
    // capped with and what completeness is judged against — forever.
    if (kind === "confirmed") {
      const restitutionCents = reconcileIncidentMoney(migrateOrder({ ...data, id: orderId }), incident).restitutionCents;
      // Stamped UNCONDITIONALLY (zero included): a hand-crafted figure can
      // never become a fabricated cap, and zero-obligation confirms are
      // frozen too (review r3 residuals 2–3).
      event.detail = { ...(event.detail ?? {}), restitutionCents: Math.max(0, restitutionCents) };
    }

    // ── Order doc: append the event (and the agreed resolution, once). ──
    // Review 23-nov: a new agreement that hands over no replacement piece
    // (refund, wait for restock) drops the stored one — keeping it left the
    // incident pointing at a piece that can no longer be delivered.
    const replacesAgreement = kind === "resolution_agreed" && !!resolution;
    const updated: OrderIncident = {
      ...incident,
      ...(replacesAgreement ? { resolution } : {}),
      ...(replacesAgreement && replacement ? { replacement } : {}),
      ...(replacesAgreement && !replacement ? { replacement: undefined } : {}),
      events: [...(incident.events ?? []), event],
    };
    const nextIncidents = incidents.map((existing, i) => (i === index ? updated : existing));
    const updatedAt = event.at;
    tx.update(orderRef, { incidents: stripUndefined(nextIncidents), updatedAt });
    return { order: migrateOrder({ ...data, id: orderId, incidents: nextIncidents, updatedAt }), changedProductIds };
  });
  // #380: the confirm's credit restitution runs post-commit. When it cannot
  // complete, the incident IS confirmed and this throws loudly — the retry
  // path above (idempotent on the event id) re-runs the release until the
  // clienta's saldo a favor is whole again.
  if (event.kind === "confirmed") {
    await restituteIncidentCredit({ orderId, storeId, incidentId, event });
  }
  return result;
}

/**
 * #203 r2 / #380: restitute, through the TRUSTED releaseCredit callable, the
 * applied credit that a CONFIRMED incident must hand back to its origins.
 * Runs after the incident event commits; idempotent per event id (the
 * callable tags its entries `rel_<eventId>_`, and a ledger that already
 * carries them makes this a no-op), so the transaction's idempotent retry of
 * a confirmed event self-heals a restitution that failed mid-flight. The cap
 * is the incident's own obligation (reconciled exactly as the pre-#380
 * in-transaction code did: against the incident WITHOUT this confirm event).
 * A shortfall — an origin missing, foreign, or not mirroring the credit it
 * should return — is never silent: it throws with an actionable Spanish
 * message, mirroring the pre-#380 fail-closed aborts.
 */
async function restituteIncidentCredit(params: {
  orderId: string;
  storeId: string;
  incidentId: string;
  event: OrderIncidentEvent;
}): Promise<void> {
  const { db } = getFirebase();
  const { orderId, storeId, incidentId, event } = params;
  const snap = await getDoc(doc(db, "orders", orderId));
  if (!snap.exists()) return;
  const data = snap.data() as Record<string, unknown>;
  if ((data.storeId ?? "") !== storeId) return;
  const incidents = Array.isArray(data.incidents) ? (data.incidents as OrderIncident[]) : [];
  const stored = incidents.find((existing) => existing.id === incidentId);
  if (!stored) return;
  const ledger = Array.isArray(data.creditLedger) ? (data.creditLedger as OrderCreditLedgerEntry[]) : [];
  // The FROZEN obligation stamped into the confirm event at confirmation
  // time (QA r3 MAYOR-1). Hand-seeded legacy docs without it fall back to a
  // fresh reconcile — the best available figure, exact for the first run.
  const storedConfirm = (stored.events ?? []).find((saved) => saved.id === event.id);
  const frozen = storedConfirm?.detail?.restitutionCents;
  const pre = { ...stored, events: (stored.events ?? []).filter((saved) => saved.id !== event.id) };
  // A frozen 0 is a FROZEN zero (no obligation ever) — only the absence of
  // the stamp (hand-seeded legacy docs) falls back to a fresh reconcile.
  const capCents = typeof frozen === "number" && Number.isSafeInteger(frozen) && frozen >= 0
    ? frozen
    : Math.max(0, reconcileIncidentMoney(migrateOrder({ ...data, id: orderId }), pre).restitutionCents);
  if (capCents <= 0) return;
  // The callable's budget is capCents − its own already-released tally, so
  // passing the FROZEN total makes each attempt release exactly the missing
  // remainder. Completeness is tagged (already landed) vs the frozen figure.
  const tagged = restitutionReleasedCents(ledger, event.id);
  if (tagged >= capCents) return; // whole — idempotent
  try {
    const result = await releaseCreditTrusted({ storeId, orderId, intentId: event.id, capCents, idPrefix: "rel_" });
    if (tagged + result.released < capCents) {
      throw new Error(
        `La incidencia quedó confirmada, pero solo se restituyeron ${(tagged + result.released) / 100} de los ${capCents / 100} pesos de saldo a favor que debían volver a la clienta. Revisa los pedidos origen del saldo (pueden faltar o no reflejar el crédito consumido) y reintenta la restitución desde la ficha de la incidencia.`
      );
    }
  } catch (error) {
    if (error instanceof Error && /solo se restituyeron/.test(error.message)) throw error;
    // Transport failure (callable down / network): the incident IS confirmed
    // and the release did not land — say so in Spanish with the pending
    // figure instead of leaking a raw `internal` at the operator (#413 UX).
    throw new Error(
      `La incidencia quedó confirmada, pero el movimiento del saldo a favor no se completó (quedan ${(capCents - tagged) / 100} pesos por devolver). Inténtalo de nuevo con el botón «Reintentar restitución» de la ficha.`
    );
  }
}

/** Σ money actually handed back (executed refunds) for this incident. */
function incidentsReturnedCentsOf(incident: OrderIncident): number {
  return (incident.events ?? []).reduce(
    (sum: number, event: OrderIncidentEvent) =>
      sum + ((event.kind === "confirmed" || event.kind === "refund_executed") && typeof event.detail?.refundExecutedCents === "number" && Number.isSafeInteger(event.detail.refundExecutedCents) ? event.detail.refundExecutedCents : 0),
    0
  );
}


/**
 * #184: assign part of a loose expense to a purchase or an order, atomically.
 * Validation against FRESH docs: the pending balance must cover the amount;
 * a purchase target must be OPEN (a received purchase's historical cost
 * allocations are never silently recalculated — asignar allí exige #202);
 * an order target must belong to the same store. Order assignments charge
 * the order via append-only `saleExpenses` (profit-only, never the sale
 * total nor the clienta's balance) in the SAME commit as the expense doc.
 * Idempotent by assignment id.
 */
export async function assignExpenseTx(params: {
  expenseId: string;
  storeId: string;
  assignment: ExpenseAssignment;
  /** For purchase targets: the purchase expense entry to append (native
   * sourcing path reuses the existing allocation machinery). */
  purchaseExpense?: { id: string; category: "sourcing_transport" | "other"; amount: number; description?: string; includeInInventoryCost?: boolean };
}): Promise<void> {
  const { db } = getFirebase();
  const { expenseId, storeId, assignment, purchaseExpense } = params;
  const expenseRef = doc(db, "expenses", expenseId);
  await runTransaction(db, async (tx) => {
    const expenseSnap = await tx.get(expenseRef);
    if (!expenseSnap.exists()) throw new Error("No se encontró el gasto.");
    const data = expenseSnap.data() as Record<string, unknown>;
    if ((data.storeId ?? "") !== storeId) throw new Error("El gasto pertenece a otra tienda.");
    const expense = { ...data, id: expenseId } as LooseExpense;
    const assignments = [...(expense.assignments ?? [])];
    if (assignments.some((existing) => existing.id === assignment.id)) return; // idempotent
    const { pendingAssignmentCents } = await import("../../lib/expenses");
    if (assignment.amountCents <= 0 || !Number.isSafeInteger(assignment.amountCents)) {
      throw new Error("El importe de la asignación debe ser mayor que cero.");
    }
    if (expense.supply) {
      throw new Error("Los suministros se distribuyen consumiéndolos, no asignándolos a compras o pedidos.");
    }
    if (pendingAssignmentCents(expense) < assignment.amountCents) {
      throw new Error(`Solo quedan ${pendingAssignmentCents(expense) / 100} pesos por asignar de este gasto.`);
    }
    const updatedAt = assignment.at;
    if (assignment.target.kind === "purchase") {
      const purchaseRef = doc(db, "purchases", assignment.target.purchaseId);
      const purchaseSnap = await tx.get(purchaseRef);
      if (!purchaseSnap.exists()) throw new Error("No se encontró la compra.");
      const purchaseData = purchaseSnap.data() as Record<string, unknown>;
      if ((purchaseData.storeId ?? "") !== storeId) throw new Error("La compra pertenece a otra tienda.");
      if (purchaseData.status === "received" || effectivePurchaseStatus(purchaseData as Purchase) === "received") {
        throw new Error("La compra ya está recibida: su costo histórico no se recalcula. Asigna el gasto por la vía de venta o registra el ajuste del periodo.");
      }
      const existingExpenses = Array.isArray(purchaseData.sourcingExpenses) ? (purchaseData.sourcingExpenses as unknown[]) : [];
      const nextExpenses = [...existingExpenses, ...(purchaseExpense ? [purchaseExpense] : [])];
      tx.update(purchaseRef, { sourcingExpenses: nextExpenses, updatedAt });
    } else {
      const orderRef = doc(db, "orders", assignment.target.orderId);
      const orderSnap = await tx.get(orderRef);
      if (!orderSnap.exists()) throw new Error("No se encontró el pedido.");
      const orderData = orderSnap.data() as Record<string, unknown>;
      if ((orderData.storeId ?? "") !== storeId) throw new Error("El pedido pertenece a otra tienda.");
      const charge: OrderSaleExpense = {
        id: `asg_${assignment.id}`,
        at: assignment.at,
        by: assignment.by,
        amountCents: assignment.amountCents,
        description: expense.description,
        expenseId,
        ...(assignment.allocations?.length ? { allocations: assignment.allocations } : {}),
      };
      tx.update(orderRef, { saleExpenses: arrayUnion(stripUndefined(charge)), updatedAt: assignment.at });
    }
    assignments.push(assignment);
    tx.update(expenseRef, { assignments: stripUndefined(assignments), updatedAt });
  });
}

/**
 * #184: consume supply units and charge the linked order, atomically.
 * Availability is validated against the FRESH expense doc (quantity can never
 * go negative); the charge is quantity × unit cost in exact cents and lands
 * on the order as append-only `saleExpenses` evidence. Idempotent by
 * consumption id.
 */
export async function consumeSupplyTx(params: {
  expenseId: string;
  storeId: string;
  consumption: SupplyConsumption;
  description?: string;
}): Promise<void> {
  const { db } = getFirebase();
  const { expenseId, storeId, consumption, description } = params;
  const expenseRef = doc(db, "expenses", expenseId);
  await runTransaction(db, async (tx) => {
    const expenseSnap = await tx.get(expenseRef);
    if (!expenseSnap.exists()) throw new Error("No se encontró el suministro.");
    const data = expenseSnap.data() as Record<string, unknown>;
    if ((data.storeId ?? "") !== storeId) throw new Error("El suministro pertenece a otra tienda.");
    const expense = { ...data, id: expenseId } as LooseExpense;
    if (!expense.supply) throw new Error("Este gasto no es un suministro.");
    if ((expense.supply.consumptions ?? []).some((existing) => existing.id === consumption.id)) return; // idempotent
    const { supplyAvailableQuantity, supplyChargeCents } = await import("../../lib/expenses");
    if (consumption.quantity <= 0 || !Number.isSafeInteger(consumption.quantity)) {
      throw new Error("La cantidad a consumir debe ser mayor que cero.");
    }
    if (supplyAvailableQuantity(expense) < consumption.quantity) {
      throw new Error(`Solo quedan ${supplyAvailableQuantity(expense)} disponibles de este suministro.`);
    }
    // Firestore requires every read before any write: the order (when linked)
    // is read first, then both writes land in one commit.
    let orderRef: ReturnType<typeof doc> | null = null;
    if (consumption.orderId) {
      orderRef = doc(db, "orders", consumption.orderId);
      const orderSnap = await tx.get(orderRef);
      if (!orderSnap.exists()) throw new Error("No se encontró el pedido.");
      const orderData = orderSnap.data() as Record<string, unknown>;
      if ((orderData.storeId ?? "") !== storeId) throw new Error("El pedido pertenece a otra tienda.");
    }
    const updatedAt = consumption.at;
    const nextSupply = {
      ...expense.supply,
      consumptions: [...(expense.supply.consumptions ?? []), consumption],
    };
    tx.update(expenseRef, { supply: stripUndefined(nextSupply), updatedAt });
    if (orderRef) {
      const charge: OrderSaleExpense = {
        id: `sup_${consumption.id}`,
        at: consumption.at,
        by: consumption.by,
        amountCents: supplyChargeCents(consumption, expense),
        description: description ?? expense.description,
        expenseId,
        supplyConsumptionId: consumption.id,
      };
      tx.update(orderRef, { saleExpenses: arrayUnion(stripUndefined(charge)), updatedAt: consumption.at });
    }
  });
}

/**
 * #333: register ONE delivery event — append-only, id-idempotent evidence of
 * pieces handed to the clienta. Validity derives from the FRESH order doc:
 * an event may never deliver more than the still-pending pieces (concurrent
 * deliveries abort instead of over-delivering), and a cancelled order admits
 * none. The event NEVER touches money or stock: the reservation already took
 * the pieces when the order was confirmed, and cobros keep their own dates.
 * When the event completes the order, the SAME commit moves it to "delivered"
 * — honoring the #165/#168 gate (an uncovered saldo demands the operator's
 * explicit confirmation and is stamped as evidence).
 */
export async function registerDeliveryTx(params: {
  orderId: string;
  storeId: string;
  delivery: OrderDelivery;
  confirmDeliveredWithBalance?: boolean;
}): Promise<Order> {
  const { db } = getFirebase();
  const { orderId, storeId, delivery } = params;
  const user = getFirebase().auth.currentUser;
  if (!user) throw new Error("Se necesita sesión para registrar entregas.");
  const orderRef = doc(db, "orders", orderId);
  return runTransaction(db, async (tx) => {
    const snap = await tx.get(orderRef);
    if (!snap.exists()) throw new Error("No se encontró el pedido.");
    const data = snap.data() as Record<string, unknown>;
    if ((data.storeId ?? "") !== storeId) throw new Error("El pedido pertenece a otra tienda.");
    if (data.orderStatus === "cancelled") throw new Error("Un pedido cancelado no admite entregas.");
    const deliveries = Array.isArray(data.deliveries) ? [...(data.deliveries as OrderDelivery[])] : [];
    // Idempotent retry: the same intent id already landed — nothing to do.
    if (deliveries.some((existing) => existing.id === delivery.id)) {
      return migrateOrder({ ...data, id: orderId });
    }
    const fresh = migrateOrder({ ...data, id: orderId });
    const validation = deliveryValidationError(fresh, delivery);
    if (validation) throw new Error(validation);
    deliveries.push(delivery);
    const next: Record<string, unknown> = {
      deliveries: stripUndefined(deliveries),
      updatedAt: new Date().toISOString(),
      // Bump the revision so a form opened BEFORE this delivery cannot save
      // its stale status over the evidence (it aborts stale and reloads) —
      // same discipline as any other order transition.
      revision: (typeof data.revision === "number" ? data.revision : 0) + 1,
    };
    const becomesDelivered =
      orderFullyDelivered({ ...fresh, deliveries: [...deliveries] }) &&
      effectiveOrderStatus(fresh) !== "delivered";
    if (orderFullyDelivered({ ...fresh, deliveries: [...deliveries] })) {
      next.orderStatus = "delivered";
    }
    // The saldo gate fires on the TRANSITION to delivered (like the save
    // path) — an already-delivered order keeps its original authorization.
    if (becomesDelivered) {
      const docMoney = {
        accumulatorCents: fresh.paymentsReceivedCents ?? 0,
        receivedCents: docReceivedCents(fresh),
      };
      if (deliveryWithBalanceBlocked(fresh, docMoney)) {
        if (!params.confirmDeliveredWithBalance) {
          throw new DeliveryWithBalanceError(uncoveredBalanceCents(fresh, docMoney));
        }
        next.deliveredWithBalanceCents = uncoveredBalanceCents(fresh, docMoney);
        next.deliveredWithBalanceConfirmedAt = new Date().toISOString();
        next.deliveredWithBalanceConfirmedBy = user.uid;
      }
    }
    tx.update(orderRef, next);
    return migrateOrder({ ...data, id: orderId, ...next });
  });
}

// ── #373: patch-based writes (never a stale full document) ──────────────────

/** One membership change, applied as a FIELD PATCH on the live docs. */
export type MembershipChange =
  | { kind: "invite"; email: string }
  | { kind: "remove"; memberUid: string }
  | { kind: "transfer"; memberUid: string };

/**
 * #373 (corte Membresías): invite/remove/transfer used to persist the WHOLE
 * store from the clone the tab opened with — a concurrent member add was
 * silently expelled and storefront/pricing edits reverted (the 2026-08
 * incident class). This transaction touches ONLY the membership fields, with
 * arrayUnion/arrayRemove (atomic per field) on BOTH planes (stores +
 * adminStores — the control plane the rules read), validating against the
 * FRESH docs. Returns the post-change membership so the local dispatch does
 * not replay a stale list.
 */
export async function applyMembershipChangeTx(
  storeId: string,
  change: MembershipChange
): Promise<{ memberUids?: string[]; pendingInvites?: string[]; ownerUid?: string }> {
  const { db } = getFirebase();
  const storeRef = doc(db, "stores", storeId);
  const adminRef = doc(db, "adminStores", storeId);
  const at = new Date().toISOString();
  return runTransaction(db, async (tx) => {
    const snap = await tx.get(storeRef);
    if (!snap.exists()) throw new Error("No se encontró la tienda.");
    const fresh = snap.data() as { memberUids?: string[]; ownerUid?: string; pendingInvites?: string[] };
    const members = fresh.memberUids ?? [];
    if (change.kind === "invite") {
      const canonical = normalizeEmail(change.email.trim().toLowerCase());
      tx.update(storeRef, { pendingInvites: arrayUnion(canonical), updatedAt: at });
      tx.update(adminRef, { pendingInvites: arrayUnion(canonical), updatedAt: at });
      return { pendingInvites: Array.from(new Set([...(fresh.pendingInvites ?? []), canonical])) };
    }
    if (change.kind === "remove") {
      if (fresh.ownerUid === change.memberUid) {
        throw new Error("La dueña de la tienda no puede salir de ella; transfiere la propiedad primero.");
      }
      if (!members.includes(change.memberUid)) return {}; // already gone — idempotent
      tx.update(storeRef, { memberUids: arrayRemove(change.memberUid), updatedAt: at });
      tx.update(adminRef, { memberUids: arrayRemove(change.memberUid), updatedAt: at });
      return { memberUids: members.filter((uid) => uid !== change.memberUid) };
    }
    if (!members.includes(change.memberUid)) {
      throw new Error("Esa persona debe ser miembro de la tienda antes de recibirla.");
    }
    if (fresh.ownerUid === change.memberUid) return {}; // already the owner
    tx.update(storeRef, { ownerUid: change.memberUid, updatedAt: at });
    tx.update(adminRef, { ownerUid: change.memberUid, updatedAt: at });
    return { ownerUid: change.memberUid };
  });
}

/**
 * #373 (backfill): normalize legacy pendingInvites against the FRESH list
 * (never the cached clone), writing both planes only when something really
 * changed. A concurrent invite added since the local snapshot survives.
 */
export async function normalizePendingInvitesTx(storeId: string): Promise<string[] | null> {
  const { db } = getFirebase();
  const storeRef = doc(db, "stores", storeId);
  const adminRef = doc(db, "adminStores", storeId);
  const at = new Date().toISOString();
  return runTransaction(db, async (tx) => {
    const snap = await tx.get(storeRef);
    if (!snap.exists()) return null;
    const invites = (snap.data().pendingInvites as string[] | undefined) ?? [];
    const normalized = Array.from(new Set(invites.map(normalizeEmail)));
    if (normalized.length === invites.length && invites.every((e, i) => e === normalized[i])) return null;
    tx.update(storeRef, { pendingInvites: normalized, updatedAt: at });
    tx.update(adminRef, { pendingInvites: normalized, updatedAt: at });
    return normalized;
  });
}

/**
 * #373 (corte Productos): the editor's save lands as a MERGE against the
 * FRESH doc — untouched operational fields (stock, cost, quarantine) carry
 * the concurrent reception/order movements, intentional edits land as
 * deltas (see lib/productMerge). Tombstone intents (#355 color transitions)
 * map to deleteField. Returns the merged product for the local dispatch.
 */
export async function saveProductPreservingConcurrentTx(
  baseline: Product | undefined,
  next: Product,
  /** #335: who saves — enables the atomic price-change trail. */
  user?: { uid: string; email?: string | null },
  updatedAt?: string
): Promise<Product> {
  const { db } = getFirebase();
  const ref = doc(db, "products", next.id);
  const at = updatedAt ?? new Date().toISOString();
  return runTransaction(db, async (tx) => {
    const snap = await tx.get(ref);
    if (snap.exists() && (snap.data().storeId ?? "") !== next.storeId) {
      throw new Error("El producto pertenece a otra tienda.");
    }
    const fresh = snap.exists() ? ({ ...snap.data(), id: next.id } as Product) : undefined;
    const merged = mergeProductOperational(baseline, next, fresh);
    const clean = stripUndefined({ ...merged, updatedAt: at }) as Record<string, unknown>;
    // Tombstones: an explicit undefined (own property) is a delete intent —
    // merge alone would keep the stale side alive forever (#355 discipline).
    for (const key of ["quantityOnHand", "variants"] as const) {
      if (Object.prototype.hasOwnProperty.call(merged, key) && merged[key] === undefined) {
        clean[key] = deleteField();
      }
    }
    tx.set(ref, clean, { merge: true });
    // #335 ∩ #373 (merge): price events land in the SAME transaction — the
    // trail can never diverge from the price, and the concurrent-safe merge
    // decides the write. Baseline prices are the "previous" the operator saw.
    if (user) {
      for (const event of buildManualPriceEvents({
        storeId: next.storeId,
        productId: next.id,
        updatedAt: at,
        uid: user.uid,
        email: user.email,
        previous: { prices: fresh?.prices ?? baseline?.prices },
        next: { prices: next.prices },
      })) {
        tx.set(doc(db, "priceEvents", event.id), event as unknown as Record<string, unknown>);
      }
    }
    return { ...merged, updatedAt: at };
  });
}

/** #373: the purchase changed elsewhere since this tab loaded it. */
export class StalePurchaseError extends Error {
  constructor() {
    super("La compra cambió en otra pestaña o dispositivo. Vuelve a abrirla antes de guardar.");
  }
}

/**
 * #373 (corte Compras): purchases get the orders' revision contract — a save
 * from a stale clone is REJECTED instead of silently winning, and append-only
 * evidence assigned concurrently (sourcing expenses) plus the receive flow's
 * own fields (status, receivedAt) carry verbatim from the fresh doc.
 */
export async function savePurchaseTx(
  purchase: Purchase,
  expectedRevision: number | null,
  baseline?: Purchase
): Promise<Purchase> {
  const { db } = getFirebase();
  const ref = doc(db, "purchases", purchase.id);
  const at = new Date().toISOString();
  return runTransaction(db, async (tx) => {
    const snap = await tx.get(ref);
    if (snap.exists() && (snap.data().storeId ?? "") !== purchase.storeId) {
      throw new Error("La compra pertenece a otra tienda.");
    }
    const freshRevision = typeof snap.data()?.revision === "number" ? (snap.data()!.revision as number) : undefined;
    if (!snap.exists()) {
      if (expectedRevision != null) throw new StalePurchaseError();
      const saved: Purchase = { ...purchase, revision: 1, updatedAt: at };
      tx.set(ref, stripUndefined(saved) as Record<string, unknown>);
      return saved;
    }
    if (freshRevision !== undefined || expectedRevision != null) {
      if (expectedRevision !== (freshRevision ?? null)) throw new StalePurchaseError();
    }
    const freshData = snap.data() as Record<string, unknown>;
    // #373 r2: `sourcingExpenses` is OWNED by the purchase form (add/edit/
    // remove via «+ Agregar gasto») — a verbatim carry silently reverted the
    // operator's own second save (review bloqueante). With the form's
    // BASELINE, the form's list is the intent and anything the baseline never
    // saw (a concurrent assignExpenseTx append, another tab) rides along.
    // Without a baseline (other callers), it stays verbatim — untouched.
    const freshExpenses = freshData.sourcingExpenses as Purchase["sourcingExpenses"] | undefined;
    let sourcingExpenses: Purchase["sourcingExpenses"];
    if (baseline) {
      const known = new Set((baseline.sourcingExpenses ?? []).map((expense) => expense.id));
      const unseen = (freshExpenses ?? []).filter((expense) => !known.has(expense.id));
      sourcingExpenses = unseen.length
        ? [...(purchase.sourcingExpenses ?? []), ...unseen]
        : purchase.sourcingExpenses;
    } else {
      sourcingExpenses = freshExpenses ?? purchase.sourcingExpenses;
    }
    // Verbatim carry: fields owned by the receive flow, never by the form.
    const carried: Record<string, unknown> = {};
    for (const key of ["status", "receivedAt"]) {
      if (freshData[key] !== undefined) carried[key] = freshData[key];
    }
    if (sourcingExpenses !== undefined) carried.sourcingExpenses = sourcingExpenses;
    const saved: Purchase = {
      ...purchase,
      ...carried,
      revision: (freshRevision ?? 0) + 1,
      updatedAt: at,
    };
    tx.set(ref, stripUndefined(saved) as Record<string, unknown>, { merge: true });
    return saved;
  });
}

/**
 * #211: persist ONE confirmed supplier-code → product association. The doc id
 * encodes the full identity, so a retry (same intent) is a plain overwrite of
 * the same doc — never a duplicate. Store-scoped; future captures only.
 */
export async function confirmSupplierLinkTx(params: {
  storeId: string;
  supplierId: string;
  code: string;
  productId: string;
  productName: string;
  confirmedBy: string;
}): Promise<SupplierProductLink> {
  const { db } = getFirebase();
  // #211 r2 M3: «/» cannot travel in a Firestore doc id — reject the code
  // BEFORE the SDK throws an opaque invalid-reference error.
  if (params.code.includes("/")) {
    throw new Error("El código del ticket contiene un carácter no válido («/»). Quita la diagonal e inténtalo de nuevo.");
  }
  const link: SupplierProductLink = {
    id: linkDocId(params.storeId, params.supplierId, params.code),
    storeId: params.storeId,
    supplierId: params.supplierId,
    code: params.code,
    // #211 r2 M1: derive from the code itself — splitting the doc id broke
    // codes that themselves contain «__» (the suggestion never fired).
    normalizedCode: normalizeSupplierCode(params.code),
    productId: params.productId,
    productName: params.productName,
    confirmedAt: new Date().toISOString(),
    confirmedBy: params.confirmedBy,
  };
  await setDoc(doc(db, "supplierLinks", link.id), link);
  return link;
}

/** #211: forget an association (the operator removed it) — future captures
 * stop suggesting; purchases that already used it keep their product. */
export async function revokeSupplierLinkTx(storeId: string, supplierId: string, code: string): Promise<void> {
  const { db } = getFirebase();
  await deleteDoc(doc(db, "supplierLinks", linkDocId(storeId, supplierId, code)));
}

/**
 * #129 (etapa lista): read the payment records of SEVERAL orders on demand —
 * the monthly close preview collects cobros by their real date. One getDocs
 * per order (no listener); only the preview's own action pays for it.
 */
// ─── #630 r2: adopted (frozen) transition cost bases ─────────────────────────

/** #630: a store's ADOPTED transition cost base for one (product, variant)
 * dimension — the catalog cost that governed when the recognized line first
 * adopted it. Deterministic id `${storeId}__${productId}__${variantId ?? "-"}`;
 * create-only and immutable by rule: the base never tracks the live catalog
 * afterwards (a later catalog edit must not rewrite historical utility). */
export type AdoptedCostBaseDoc = {
  id: string;
  storeId: string;
  productId: string;
  variantId: string | null;
  unitCost: number;
  provenance: "catalog_at_adoption";
  adoptedAt: string;
  adoptedBy: string;
};

export function adoptedCostBaseDocId(storeId: string, productId: string, variantId?: string): string {
  return `${storeId}__${productId}__${variantId ?? "-"}`;
}

export async function loadAdoptedCostBases(storeId: string): Promise<Array<AdoptedCostBaseDoc & { id: string }>> {
  const { db } = getFirebase();
  const snap = await getDocs(query(collection(db, "costBases"), where("storeId", "==", storeId)));
  return snap.docs.map((entry) => ({ ...(entry.data() as AdoptedCostBaseDoc), id: entry.id }));
}

/** Seal the adoption ONCE — idempotent: when the doc already exists (another
 * session raced) the EXISTING frozen base returns untouched, never edited. */
export async function adoptCostBase(base: AdoptedCostBaseDoc): Promise<AdoptedCostBaseDoc & { id: string }> {
  const { db } = getFirebase();
  const ref = doc(db, "costBases", base.id);
  return runTransaction(db, async (tx) => {
    const current = await tx.get(ref);
    if (current.exists()) return { ...(current.data() as AdoptedCostBaseDoc), id: current.id };
    tx.set(ref, base as unknown as Record<string, unknown>);
    return base;
  });
}

export async function loadOrderPaymentsDocs(orderIds: string[]): Promise<Record<string, OrderPayment[]>> {
  const { db } = getFirebase();
  const result: Record<string, OrderPayment[]> = {};
  for (const orderId of orderIds) {
    const snap = await getDocs(query(collection(db, "orders", orderId, "payments")));
    result[orderId] = snap.docs.map((doc) => ({ ...(doc.data() as OrderPayment), id: doc.id }));
  }
  return result;
}

/**
 * #132 (FER-17): persist Fer's CONFIRMED monthly ranking. Append-only by
 * construction — the doc id encodes store+month+revision, so a late-refund
 * re-confirmation is a NEW doc and confirmed history is never rewritten.
 */
export async function saveRankingConfirmationTx(confirmation: RankingConfirmation): Promise<void> {
  const { db } = getFirebase();
  await setDoc(doc(db, "rankingConfirmations", confirmation.id), confirmation as unknown as Record<string, unknown>);
}

/** #132: the latest confirmation stored for a store+month (highest revision). */
export async function loadRankingConfirmation(
  storeId: string,
  year: number,
  month: number
): Promise<RankingConfirmation | null> {
  const { db } = getFirebase();
  const snap = await getDocs(
    query(
      collection(db, "rankingConfirmations"),
      where("storeId", "==", storeId),
      where("year", "==", year),
      where("month", "==", month)
    )
  );
  const docs = snap.docs.map((d) => d.data() as RankingConfirmation);
  if (docs.length === 0) return null;
  return docs.sort((a, b) => b.revision - a.revision)[0];
}

/** Deterministic doc id: store + month + revision (append-only versions). */
export function rankingConfirmationId(storeId: string, year: number, month: number, revision: number): string {
  return `${storeId}__${year}-${String(month).padStart(2, "0")}${revision > 1 ? `__r${revision}` : ""}`;
}

/**
 * #524: convert a confirmed order into a point's first surtido
 * («Usar como surtido inicial»). The TRUSTED convertOrderToFirstSurtido
 * callable owns the whole movement in one Admin transaction (order link,
 * point entries with exact cents, operation evidence); this wrapper only
 * checks the call shape so an obvious client bug fails fast with a clear
 * message instead of a callable round-trip. Idempotent per intentId: a
 * retry after success reports alreadyConverted and writes nothing.
 * #568 (PO 28-nov): when the order carries a delivery ledger, the callable
 * requires Fer's explicit confirmation that every piece stayed at the point.
 */
export async function convertOrderToFirstSurtidoTx(params: {
  storeId: string;
  pointId: string;
  orderId: string;
  physicalDate: string;
  intentId: string;
  piecesStayedAtPoint?: boolean;
}): Promise<ConvertOrderResult> {
  const { storeId, pointId, orderId, physicalDate, intentId, piecesStayedAtPoint } = params;
  if (!storeId || !pointId || !orderId || !intentId) {
    throw new Error("La conversión necesita tienda, punto, pedido e identificador de intento.");
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(physicalDate)) {
    throw new Error("La fecha física de entrega no es válida.");
  }
  return convertOrderTrusted({ storeId, pointId, orderId, physicalDate, intentId, piecesStayedAtPoint });
}

/** #631: load the period's reconciliation (null = sin cotejar todavía). */
export async function loadCloseReconciliation(
  storeId: string,
  period: string
): Promise<CloseReconciliationDoc | null> {
  const { db } = getFirebase();
  const snap = await getDoc(doc(db, "closeReconciliations", closeReconciliationDocId(storeId, period)));
  if (!snap.exists()) return null;
  return { ...(snap.data() as CloseReconciliationDoc), id: snap.id };
}

/** #631: save the reconciliation with optimistic concurrency (#373 idiom) —
 * a save from a stale clone throws a typed conflict instead of silently
 * winning. Rules enforce owner-only writes for the store. */
export async function saveCloseReconciliation(
  doc_: CloseReconciliationDoc
): Promise<CloseReconciliationDoc> {
  const { db } = getFirebase();
  const ref = doc(db, "closeReconciliations", doc_.id);
  const saved = await runTransaction(db, async (tx) => {
    const current = await tx.get(ref);
    if (current.exists() && (current.get("revision") as number) !== doc_.revision) {
      throw new Error("CONFLICT: la conciliación cambió en otra sesión; recarga y vuelve a intentar.");
    }
    const next = { ...doc_, revision: doc_.revision + 1 };
    tx.set(ref, next as unknown as Record<string, unknown>);
    return next;
  });
  return saved as CloseReconciliationDoc;
}
