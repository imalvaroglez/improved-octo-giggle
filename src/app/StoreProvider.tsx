import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useReducer,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { effectivePurchaseStatus } from "../types";
import type {
  AppState,
  Store,
  Product,
  Customer,
  Order,
  Category,
  Supplier,
  Purchase,
  OrderPayment,
  PurchaseExpense,
  Storefront,
  StorePackaging,
  PricingRulesConfig,
  PricingRule,
  OrderDeliveryLine,
  CardPayment,
  PurchasePaymentMethod,
  PointOfSale,
} from "../types";
import { CURRENT_ORDER_SCHEMA_VERSION } from "../types";
import { loadPreferredStoreId, savePreferredStoreId } from "../lib/storage";
import { projectionProbeMarker } from "../lib/projectionProbe";
import { migrateCatalog } from "../lib/catalog";
import { uid } from "../lib/ids";
import { nowIso, todayIso } from "../lib/dates";
import { reservationDeltasForOrderChange } from "../lib/inventory";
import { receivedProductsFromStockUpdates } from "../lib/purchases";
import { ruleChangeEvent } from "../lib/priceDiagnostics";
import type {
  ConvertOrderResult,
  RegisterPointCutParams,
  RegisterPointCutResult,
  RegisterPointCutPaymentParams,
  RegisterPointCutPaymentResult,
  AnnulPointCutParams,
  AnnulPointCutResult,
  CorrectPointCutParams,
  CorrectPointCutResult,
} from "./firebase/pointFunctions";
import {
  savePointIdentityTrusted,
  type PointRename,
  registerPointCutTrusted,
  registerPointCutPaymentTrusted,
  annulPointCutTrusted,
  correctPointCutTrusted,
  stockPointTrusted,
  withdrawFromPointTrusted,
  deliverExhibitorsTrusted,
  confirmExhibitorCostTrusted,
  withdrawExhibitorsTrusted,
  type StockPointLine,
  type StockPointResult,
  type WithdrawLine,
  type WithdrawResult,
  type DeliverExhibitorLine,
  type DeliverExhibitorsResult,
  type ConfirmExhibitorCostResult,
  type WithdrawExhibitorLine,
  type WithdrawExhibitorsResult,
} from "./firebase/pointFunctions";
import {
  ensureStoreFinancials,
  loadCardPayments,
  saveCardPayment,
  convertOrderToFirstSurtidoTx,
} from "./firebase/firestoreData";
import { effectiveOrderStatus, migrateOrder, paymentStatusForOrder } from "../lib/orders";
import { deliveryWithBalanceBlocked, sameInstallmentPlan, uncoveredBalanceCents } from "../features/orders/installments";
import {
  buildAdjustmentRecord,
  buildPaymentRecord,
  docReceivedCents,
  mergePayments,
  reconcileOrderPayments,
  type PaymentRecordInput,
} from "../features/orders/payments";
import { creditAvailableCents, ordersForCustomer, planCreditApplications } from "../features/orders/customerCredit";
import { useAuth } from "./firebase/AuthProvider";
export { CategoryRulesConflictError, PublicCatalogProjectionError } from "./firebase/firestoreData";
import type { AppUser } from "./firebase/auth";
import type { RankingConfirmation } from "../types";
import type { OrderIncident, OrderIncidentEvent, LooseExpense, ExpenseAssignment, SupplyConsumption } from "../types";
import { normalizeEmail, sendInviteLink } from "./firebase/auth";
import { linkDocId } from "../lib/supplierLinks";
import {
  loadCloudState,
  subscribeCloudState,
  saveEntity,
  applyMembershipChangeTx,
  normalizePendingInvitesTx,
  saveProductPreservingConcurrentTx,
  savePurchaseTx,
  confirmSupplierLinkTx,
  revokeSupplierLinkTx,
  saveRankingConfirmationTx,
  rankingConfirmationId,
  saveStorefrontBatch,
  saveStorePackaging,
  savePricingRules,
  saveCategoryPricingRules,
  applyProductPrices as applyProductPricesBatch,
  recordRuleChangeEvent,
  projectPublicForStore,
  deleteEntity,
  retainStoreEvidence,
  claimSlug,
  republishStockSignals,
  unprojectPublicForStore,
  upsertPublicProduct,
  removePublicProductDoc,
  rebuildPublicCatalog,
  receivePurchaseTx,
  appendPurchaseExpenseTx,
  createDraftProductsForPurchaseTx,
  saveOrderWithStockTx,
  deleteOrderWithStockTx,
  fetchOrderPayments,
  registerOrderPaymentTx,
  materializeInheritedDepositTx,
  applyCustomerCreditTx,
  releaseCustomerCreditTx,
  getOrderFreshRevision,
  openIncidentTx,
  registerDeliveryTx,
  applyIncidentEventTx,
  assignExpenseTx,
  consumeSupplyTx,
  StaleOrderError,
  PurchaseAlreadyReceived,
  PublicCatalogProjectionError,
  DeliveryWithBalanceError,
  stripUndefined,
} from "./firebase/firestoreData";
import { deleteProductImage, deletePurchasePdf } from "./firebase/storage";

// Actions: every mutation flows through here. The active store scopes normal UI
// work; membership and super_admin access are enforced by Firebase rules.
export type Action =
  | { type: "ADD_EXPENSE"; expense: LooseExpense }
  | { type: "UPDATE_EXPENSE"; expense: LooseExpense }
  | { type: "UPSERT_POINT"; point: PointOfSale }
  | { type: "DELETE_EXPENSE"; expenseId: string }
  | { type: "ADD_STORE"; store: Store }
  | { type: "UPDATE_STORE"; store: Store }
  | { type: "DELETE_STORE"; storeId: string }
  | { type: "SET_ACTIVE_STORE"; storeId: string }
  | { type: "REPLACE_STORES"; stores: Store[] }
  | { type: "ADD_PRODUCT"; product: Product }
  | { type: "UPDATE_PRODUCT"; product: Product }
  | { type: "DELETE_PRODUCT"; productId: string }
  | { type: "ADD_CATEGORY"; category: Category }
  | { type: "UPDATE_CATEGORY"; category: Category }
  | { type: "DELETE_CATEGORY"; categoryId: string }
  | { type: "ADD_SUPPLIER"; supplier: Supplier }
  | { type: "UPDATE_SUPPLIER"; supplier: Supplier }
  | { type: "DELETE_SUPPLIER"; supplierId: string }
  | { type: "ADD_PURCHASE"; purchase: Purchase }
  | { type: "UPDATE_PURCHASE"; purchase: Purchase }
  | { type: "DELETE_PURCHASE"; purchaseId: string }
  | { type: "ADD_CUSTOMER"; customer: Customer }
  | { type: "UPDATE_CUSTOMER"; customer: Customer }
  | { type: "DELETE_CUSTOMER"; customerId: string }
  | { type: "ADD_ORDER"; order: Order }
  | { type: "UPDATE_ORDER"; order: Order }
  | { type: "APPLY_ORDER_PAYMENTS"; order: Order }
  | { type: "REPLACE_CLOUD_STATE"; state: AppState }
  | { type: "DELETE_ORDER"; orderId: string }
  // cloud sync pushes a whole state
  | { type: "REPLACE_STATE"; state: AppState }
  | { type: "UPSERT_SUPPLIER_LINK"; link: import("../lib/supplierLinks").SupplierProductLink }
  | { type: "REMOVE_SUPPLIER_LINK"; id: string }
  | { type: "ADD_RANKING_CONFIRMATION"; confirmation: import("../types").RankingConfirmation }
  // purchase-ux2 bulk create: products + their purchase land in ONE dispatch
  // so the UI never shows a half-created batch.
  | { type: "BULK_CREATE_FOR_PURCHASE"; products: Product[]; purchase: Purchase };

// Exported for direct unit testing of state transitions (stock reservation,
// cascade deletes, entity CRUD) without spinning up a React tree.
export function reducer(state: AppState, action: Action): AppState {
  switch (action.type) {
    case "UPSERT_POINT": {
      const { point } = action;
      const nextPoints = state.points.some((p) => p.id === point.id)
        ? state.points.map((p) => (p.id === point.id ? point : p))
        : [...state.points, point];
      return { ...state, points: nextPoints };
    }
    case "ADD_EXPENSE": {
      if (state.expenses.some((e) => e.id === action.expense.id)) return state;
      return { ...state, expenses: [...state.expenses, action.expense] };
    }
    case "UPDATE_EXPENSE": {
      return { ...state, expenses: state.expenses.map((e) => (e.id === action.expense.id ? action.expense : e)) };
    }
    case "DELETE_EXPENSE": {
      return { ...state, expenses: state.expenses.filter((e) => e.id !== action.expenseId) };
    }
    case "ADD_STORE":
      // Upsert-by-id: a late ADD must never duplicate an entity the cloud
      // listener already delivered (#232). Keeps the store selected either way.
      return {
        ...state,
        stores: state.stores.some((s) => s.id === action.store.id)
          ? state.stores.map((s) => (s.id === action.store.id ? action.store : s))
          : [...state.stores, action.store],
        activeStoreId: action.store.id,
      };
    case "UPDATE_STORE":
      return { ...state, stores: state.stores.map((s) => (s.id === action.store.id ? action.store : s)) };
    case "DELETE_STORE": {
      const activeStoreId = state.activeStoreId === action.storeId
        ? state.stores.find((store) => store.id !== action.storeId)?.id ?? null
        : state.activeStoreId;
      const belongsToActiveStore = (item: { storeId: string }) => item.storeId === activeStoreId;
      return {
        ...state,
        stores: state.stores.filter((s) => s.id !== action.storeId),
        products: (state.products ?? []).filter(belongsToActiveStore),
        categories: (state.categories ?? []).filter(belongsToActiveStore),
        suppliers: (state.suppliers ?? []).filter(belongsToActiveStore),
        purchases: (state.purchases ?? []).filter(belongsToActiveStore),
        customers: (state.customers ?? []).filter(belongsToActiveStore),
        orders: (state.orders ?? []).filter(belongsToActiveStore),
        expenses: (state.expenses ?? []).filter(belongsToActiveStore),
        supplierLinks: (state.supplierLinks ?? []).filter(belongsToActiveStore),
        rankingConfirmations: (state.rankingConfirmations ?? []).filter(belongsToActiveStore),
        points: (state.points ?? []).filter(belongsToActiveStore),
        pointEntries: (state.pointEntries ?? []).filter(belongsToActiveStore),
        pointOperations: (state.pointOperations ?? []).filter(belongsToActiveStore),
        pointExhibitors: (state.pointExhibitors ?? []).filter(belongsToActiveStore),
        activeStoreId,
      };
    }
    case "SET_ACTIVE_STORE": {
      const activeStoreId = action.storeId || null;
      return {
        ...state,
        activeStoreId,
        products: state.products.filter((item) => item.storeId === activeStoreId),
        categories: state.categories.filter((item) => item.storeId === activeStoreId),
        suppliers: state.suppliers.filter((item) => item.storeId === activeStoreId),
        purchases: state.purchases.filter((item) => item.storeId === activeStoreId),
        customers: state.customers.filter((item) => item.storeId === activeStoreId),
        orders: state.orders.filter((item) => item.storeId === activeStoreId),
        expenses: state.expenses.filter((item) => item.storeId === activeStoreId),
        supplierLinks: (state.supplierLinks ?? []).filter((item) => item.storeId === activeStoreId),
        rankingConfirmations: (state.rankingConfirmations ?? []).filter((item) => item.storeId === activeStoreId),
        points: state.points.filter((item) => item.storeId === activeStoreId),
        pointEntries: state.pointEntries.filter((item) => item.storeId === activeStoreId),
        pointOperations: state.pointOperations.filter((item) => item.storeId === activeStoreId),
        pointExhibitors: state.pointExhibitors.filter((item) => item.storeId === activeStoreId),
      };
    }
    case "REPLACE_STORES":
      return { ...state, stores: action.stores };
    case "ADD_PRODUCT":
      // Upsert-by-id: idempotent against the cloud-listener race (#232).
      return {
        ...state,
        products: state.products.some((x) => x.id === action.product.id)
          ? state.products.map((x) => (x.id === action.product.id ? action.product : x))
          : [...state.products, action.product],
      };
    case "UPDATE_PRODUCT":
      return { ...state, products: state.products.map((p) => (p.id === action.product.id ? action.product : p)) };
    case "DELETE_PRODUCT":
      return { ...state, products: state.products.filter((p) => p.id !== action.productId) };
    case "ADD_CATEGORY":
      // Upsert-by-id: idempotent against the cloud-listener race (#232).
      return {
        ...state,
        categories: state.categories.some((x) => x.id === action.category.id)
          ? state.categories.map((x) => (x.id === action.category.id ? action.category : x))
          : [...state.categories, action.category],
      };
    case "UPDATE_CATEGORY":
      return { ...state, categories: state.categories.map((c) => (c.id === action.category.id ? action.category : c)) };
    case "DELETE_CATEGORY":
      return { ...state, categories: state.categories.filter((c) => c.id !== action.categoryId) };
    case "ADD_SUPPLIER":
      // Upsert-by-id: idempotent against the cloud-listener race (#232).
      return {
        ...state,
        suppliers: state.suppliers.some((x) => x.id === action.supplier.id)
          ? state.suppliers.map((x) => (x.id === action.supplier.id ? action.supplier : x))
          : [...state.suppliers, action.supplier],
      };
    case "UPDATE_SUPPLIER":
      return { ...state, suppliers: state.suppliers.map((s) => (s.id === action.supplier.id ? action.supplier : s)) };
    case "DELETE_SUPPLIER":
      return { ...state, suppliers: state.suppliers.filter((s) => s.id !== action.supplierId) };
    case "ADD_PURCHASE":
      // Upsert-by-id: idempotent against the cloud-listener race (#232).
      return {
        ...state,
        purchases: state.purchases.some((x) => x.id === action.purchase.id)
          ? state.purchases.map((x) => (x.id === action.purchase.id ? action.purchase : x))
          : [...state.purchases, action.purchase],
      };
    case "UPDATE_PURCHASE":
      return { ...state, purchases: state.purchases.map((p) => (p.id === action.purchase.id ? action.purchase : p)) };
    case "DELETE_PURCHASE":
      return { ...state, purchases: state.purchases.filter((p) => p.id !== action.purchaseId) };
    case "ADD_CUSTOMER":
      // Upsert-by-id: idempotent against the cloud-listener race (#232).
      return {
        ...state,
        customers: state.customers.some((x) => x.id === action.customer.id)
          ? state.customers.map((x) => (x.id === action.customer.id ? action.customer : x))
          : [...state.customers, action.customer],
      };
    case "UPDATE_CUSTOMER":
      return { ...state, customers: state.customers.map((c) => (c.id === action.customer.id ? action.customer : c)) };
    case "DELETE_CUSTOMER":
      return { ...state, customers: state.customers.filter((c) => c.id !== action.customerId) };
    case "ADD_ORDER":
      // Upsert-by-id: idempotent against the cloud-listener race (#232).
      return {
        ...state,
        orders: state.orders.some((x) => x.id === action.order.id)
          ? state.orders.map((x) => (x.id === action.order.id ? action.order : x))
          : [...state.orders, action.order],
      };
    case "UPDATE_ORDER":
      return { ...state, orders: state.orders.map((o) => (o.id === action.order.id ? action.order : o)) };
    case "APPLY_ORDER_PAYMENTS":
      return { ...state, orders: state.orders.map((order) => reconcileOrderPayments(order, action.order)) };
    case "DELETE_ORDER":
      return { ...state, orders: state.orders.filter((o) => o.id !== action.orderId) };
    case "REPLACE_CLOUD_STATE":
    case "REPLACE_STATE": {
      // A cloud sync must never move the user to another store: on slow
      // backends the snapshot can land after the user switched/created one,
      // reverting their selection (and the screen they're looking at).
      const currentOrders = new Map(state.orders.map((order) => [order.id, order]));
      const incoming = action.type === "REPLACE_CLOUD_STATE" ? {
        ...action.state,
        orders: action.state.orders.map((order) => {
          const current = currentOrders.get(order.id);
          if (!current || current.storeId !== order.storeId) return order;
          const business = (current.revision ?? 0) > (order.revision ?? 0) ? current : order;
          return reconcileOrderPayments(business, current);
        }),
      } : action.state;
      // #543: with the stores already loaded, an EMPTY selection means the
      // person is choosing right now («Cambiar tienda» opened the chooser).
      // A sync landing in that instant used to close it and put her in a
      // store she did not pick. The first load (no stores yet) still takes
      // the synced selection.
      const choosing = !state.activeStoreId && state.stores.length > 0;
      return choosing || (state.activeStoreId && incoming.stores.some((s) => s.id === state.activeStoreId))
        ? { ...incoming, activeStoreId: state.activeStoreId }
        : incoming;
    }
    case "UPSERT_SUPPLIER_LINK": {
      // #211: replace-by-id — an idempotent retry never duplicates.
      const links = state.supplierLinks ?? [];
      return { ...state, supplierLinks: links.some((l) => l.id === action.link.id) ? links.map((l) => (l.id === action.link.id ? action.link : l)) : [...links, action.link] };
    }
    case "REMOVE_SUPPLIER_LINK":
      return { ...state, supplierLinks: (state.supplierLinks ?? []).filter((l) => l.id !== action.id) };
    case "ADD_RANKING_CONFIRMATION":
      // #132: append the confirmation; a revision REPLACES the previous doc's
      // place in state (highest revision wins on every read).
      return { ...state, rankingConfirmations: [...(state.rankingConfirmations ?? []).filter((c) => c.id !== action.confirmation.id), action.confirmation] };
    case "BULK_CREATE_FOR_PURCHASE": {
      const products = [...state.products];
      for (const product of action.products) {
        const i = products.findIndex((p) => p.id === product.id);
        if (i >= 0) products[i] = product;
        else products.push(product);
      }
      const exists = state.purchases.some((p) => p.id === action.purchase.id);
      return {
        ...state,
        products,
        purchases: exists
          ? state.purchases.map((p) => (p.id === action.purchase.id ? action.purchase : p))
          : [...state.purchases, action.purchase],
      };
    }
    default:
      return state;
  }
}

type StoreContextValue = {
  state: AppState;
  activeStore: Store | null;
  cloud: boolean;
  stateStatus: "idle" | "loading" | "ready" | "error";
  stateError: string | null;
  retryStateLoad: () => void;
  /** #279: from-activation position state + its on-demand actions. */
  financial: { status: "idle" | "loading" | "ready" | "error"; activatedAt?: string; cardPayments: CardPayment[] };
  loadFinancialPosition: () => Promise<void>;
  registerCardPayment: (input: { amountCents: number; date: string; note?: string }) => Promise<void>;
  /**
   * A background WRITE that Firestore rejected (the initial LOAD failure is
   * `stateError` instead). `retry` replays the failed operation — never a page
   * reload — and clears the notice on success. See persist-entity-error-handling.
   */
  syncError: { label: string; retry: () => Promise<void> } | null;
  dismissSyncError: () => void;
  draftOwnerId: string;
  /** The signed-in operator (uid + role) — screens gate owner-only actions
   * without every test tree needing an AuthProvider. #474. */
  authUser: ReturnType<typeof useAuth>["user"];
  addStore: (input: Omit<Store, "id" | "createdAt" | "updatedAt">) => Promise<Store>;
  updateStore: (patch: Partial<Store> & { id: string }) => Promise<void>;
  saveStorefront: (storeId: string, storefront: Storefront) => Promise<void>;
  /** #253: members may save the packaging profile (field-scoped rules path). */
  savePackaging: (packaging: StorePackaging) => Promise<void>;
  /** #254: members may save the pricing rules (same field-scoped path). */
  savePricingRules: (
    pricingRules: PricingRulesConfig,
    ruleEvent?: { categoryId: string | null; summary: string }
  ) => Promise<void>;
  /** #289: apply ONLY prices — scoped batch write (never a full product
   * upsert), public catalog republished once from the merged local state. */
  applyProductPrices: (updates: Array<{ id: string; prices: Record<string, number> }>) => Promise<void>;
  /** #280: save ONE category's rules atomically — other categories, byTier and
   * byProduct are overlaid on the fresh Firestore doc, never replaced from a
   * stale client clone. `null` deletes the category's table. P0-2:
   * `expectedSignature` is the table the client loaded; if the saved table
   * changed meanwhile, the save is REJECTED (CategoryRulesConflictError). */
  saveCategoryPricingRules: (categoryId: string, rules: Record<string, PricingRule> | null, expectedSignature: string, ruleEvent?: { summary: string }) => Promise<void>;
  deleteStore: (storeId: string) => void;
  inviteMember: (storeId: string, email: string) => Promise<"pending">;
  removeMember: (storeId: string, uid: string) => Promise<void>;
  transferStoreOwnership: (storeId: string, memberUid: string) => Promise<void>;
  /** #211: persist one confirmed supplier-code → product association. */
  confirmSupplierLink: (input: { storeId: string; supplierId: string; code: string; productId: string; productName: string }) => Promise<void>;
  /** #211: forget an association — future captures stop suggesting it. */
  revokeSupplierLink: (storeId: string, supplierId: string, code: string) => Promise<void>;
  /** #132 (FER-17): persist Fer's CONFIRMED monthly ranking (append-only). */
  confirmRanking: (input: {
    storeId: string;
    year: number;
    month: number;
    entries: Array<{ customerId: string; name: string; netCents: number; pieces: number; rank: number }>;
    tieResolutions: Array<{ customerIds: string[]; motive: string }>;
    revisionMotive?: string;
  }) => Promise<void>;
  /** Republish a store's public catalog projection (backfill / repair). */
  republishCatalog: (storeId: string) => Promise<void>;
  setActiveStore: (storeId: string | null) => void;
  upsertProduct: (product: Product, baseline?: Product) => Promise<Product>;
  deleteProduct: (productId: string) => Promise<void>;
  upsertCategory: (category: Category) => Promise<void>;
  deleteCategory: (categoryId: string) => Promise<void>;
  upsertSupplier: (supplier: Supplier) => Promise<void>;
  deleteSupplier: (supplierId: string) => Promise<void>;
  upsertPurchase: (purchase: Purchase, expectedRevision?: number | null, baseline?: Purchase) => Promise<Purchase>;
  /** #279 QA (MAYOR-3): classify (or reclassify) a received purchase's
   * payment method — the only edit received evidence allows besides
   * saleCostAdjustments (rules-enforced). */
  classifyPurchasePayment: (purchase: Purchase, classification: { paymentMethod?: PurchasePaymentMethod; ticketPaymentMethods: Record<string, PurchasePaymentMethod> }) => Promise<Purchase>;
  /**
   * Bulk-create private draft products and save the purchase that links them
   * in one atomic commit (cloud-only: the PDF import flow requires cloud).
   * One reducer action reflects the whole batch locally.
   */
  createDraftProductsForPurchase: (products: Product[], purchase: Purchase) => Promise<void>;
  /** The ONLY operation that moves inventory. Idempotent; throws "received" softly. */
  receivePurchase: (purchase: Purchase) => Promise<"received" | "already">;
  /**
   * Append ONE post-reception expense to a received journey purchase
   * (FER-02): cloud-only, append-only evidence; never touches inventory.
   * Returns the canonical updated purchase.
   */
  adjustReceivedPurchase: (purchase: Purchase, expense: PurchaseExpense) => Promise<Purchase>;
  deletePurchase: (purchaseId: string) => void;
  upsertCustomer: (customer: Customer) => Promise<void>;
  deleteCustomer: (customerId: string) => Promise<void>;
  upsertOrder: (order: Order, options?: { expectedRevision?: number | null; mutationId?: string; confirmDeliveredWithBalance?: boolean; depositCorrectionNote?: string }) => Promise<Order>;
  deleteOrder: (orderId: string, expectedRevision: number) => Promise<void>;
  /** #203 after-sales incidents (ficha linked to the order). */
  openIncident: (order: Order, incident: Omit<OrderIncident, "events">) => Promise<void>;
  /** #333: register delivery evidence (pieces handed to the clienta) as ONE
   * append-only, id-idempotent event. Completing the order honors the
   * #165/#168 saldo gate via the thrown DeliveryWithBalanceError. */
  registerDelivery: (
    order: Order,
    delivery: { id: string; lines: OrderDeliveryLine[]; deliveredAt: string },
    options?: { confirmDeliveredWithBalance?: boolean }
  ) => Promise<Order>;
  applyIncidentEvent: (
    order: Order,
    incidentId: string,
    event: Omit<OrderIncidentEvent, "at" | "by">,
    extra?: { resolution?: OrderIncident["resolution"]; replacement?: OrderIncident["replacement"] }
  ) => Promise<void>;
  /** #184 loose expenses. */
  saveExpense: (expense: LooseExpense) => Promise<void>;
  /** #524: create/update a point of sale (config doc, client-writable). */
  savePoint: (point: PointOfSale) => Promise<void>;
  renamePoint: (input: PointRename) => Promise<boolean>;
  /** #524: convert a confirmed order into a point's first surtido (trusted
   * callable; idempotent per intentId). */
  convertOrderToFirstSurtido: (params: { storeId: string; pointId: string; orderId: string; physicalDate: string; intentId: string }) => Promise<ConvertOrderResult>;
  /** #524: register a point's corte (sales + write-offs + confirmed
   * commission, effective date) through the trusted callable. */
  registerPointCut: (params: RegisterPointCutParams) => Promise<RegisterPointCutResult>;
  /** #524: register a corte's full payment on its real date + method. */
  registerPointCutPayment: (params: RegisterPointCutPaymentParams) => Promise<RegisterPointCutPaymentResult>;
  /** #524: annul the latest unpaid corte (motive required). */
  annulPointCut: (params: AnnulPointCutParams) => Promise<AnnulPointCutResult>;
  /** #583: correct the latest unpaid corte's capture in one atomic
   * replacement (motive required; date/commission stay the original's). */
  correctPointCut: (params: CorrectPointCutParams) => Promise<CorrectPointCutResult>;
  /** #524: move available warehouse pieces to the point (label price
   * confirmed by the operator); republishes public availability after. */
  stockPoint: (params: { storeId: string; pointId: string; physicalDate: string; intentId: string; lines: StockPointLine[] }) => Promise<StockPointResult>;
  /** #524: return sellable pieces from the point to their exact variant. */
  withdrawFromPoint: (params: { storeId: string; pointId: string; intentId: string; lines: WithdrawLine[] }) => Promise<WithdrawResult>;
  /** #524 Exhibidores: register one fixture delivery (rows of name + pieces
   * + optional unit cost; apertura flag) through the trusted callable. */
  deliverPointExhibitors: (params: {
    storeId: string;
    pointId: string;
    intentId: string;
    physicalDate: string;
    opening: boolean;
    lines: DeliverExhibitorLine[];
  }) => Promise<DeliverExhibitorsResult>;
  /** #524 Exhibidores: seal the pending unit cost of pieces (immutable once
   * confirmed; same value = idempotent no-op). */
  confirmExhibitorCost: (params: {
    storeId: string;
    pointId: string;
    items: Array<{ exhibitorId: string; unitCostCents: number }>;
  }) => Promise<ConfirmExhibitorCostResult>;
  /** #524 Exhibidores: retire assigned pieces (oldest of each row first),
   * keeping the full history. Operational registry only. */
  withdrawPointExhibitors: (params: {
    storeId: string;
    pointId: string;
    intentId: string;
    physicalDate: string;
    lines: WithdrawExhibitorLine[];
  }) => Promise<WithdrawExhibitorsResult>;
  deleteExpense: (expenseId: string) => Promise<void>;
  assignExpense: (
    expense: LooseExpense,
    assignment: Omit<ExpenseAssignment, "at" | "by">,
    purchaseExpense?: { id: string; category: "sourcing_transport" | "other"; amount: number; description?: string; includeInInventoryCost?: boolean }
  ) => Promise<void>;
  consumeSupply: (expense: LooseExpense, consumption: Omit<SupplyConsumption, "at" | "by">, description?: string) => Promise<void>;
  /** Payment records loaded this session (cloud reads; not local legacy state). */
  payments: OrderPayment[];
  /** Load one order's payment records from Firestore. Rejects on failure. */
  loadOrderPayments: (orderId: string) => Promise<void>;
  /** Register a cobro/adjustment idempotently; requires a session. */
  registerOrderPayment: (order: Order, input: PaymentRecordInput) => Promise<void>;
  materializeInheritedDeposit: (order: Order, input: { method: "cash" | "transfer"; date: string }) => Promise<void>;
};

const StoreContext = createContext<StoreContextValue | null>(null);

export function StoreProvider({ children }: { children: ReactNode }) {
  const { user } = useAuth();
  const cloud = !!user;
  // #488 r2: one heartbeat per provider mount. NOTE: it only proves the
  // channel of the document IT mounted in — the spec's per-document [channel]
  // marker is the one that discriminates "never fired" from "record lost".
  useEffect(() => {
    if (import.meta.env.DEV) console.info(projectionProbeMarker("heartbeat", "heartbeat"));
  }, []);
  const [state, dispatch] = useReducer(reducer, undefined, emptyAppState);
  // Background retries must use this render's catalog, not their old capture.
  const latestState = useRef(state);
  latestState.current = state;
  const [cloudLoad, setCloudLoad] = useState<{
    uid: string | null;
    status: "idle" | "loading" | "ready" | "error";
    error: string | null;
  }>({ uid: null, status: "idle", error: null });
  const [loadAttempt, setLoadAttempt] = useState(0);
  const pendingStoreSelection = useRef<{ uid: string; storeId: string | null } | null>(null);
  const hydratedUid = useRef<string | null>(null);
  const cloudLoadGeneration = useRef(0);
  // Background-write failures surface here (writes only; the initial load
  // failure lives in stateError/stateStatus). Versioned so a retry can't clear
  // a notice a newer failure already replaced.
  const [syncError, setSyncError] = useState<StoreContextValue["syncError"]>(null);
  // #279: the from-activation financial position state — loaded on demand
  // (two bounded reads, no listener) and reset when the active store changes.
  const [financial, setFinancial] = useState<{ status: "idle" | "loading" | "ready" | "error"; activatedAt?: string; cardPayments: CardPayment[] }>({ status: "idle", cardPayments: [] });
  const financialLoadGeneration = useRef(0);
  useLayoutEffect(() => {
    financialLoadGeneration.current += 1;
    setFinancial({ status: "idle", cardPayments: [] });
  }, [state.activeStoreId]);
  const syncErrorVersion = useRef(0);
  // Hydration-race guard: auth can change while a load/write/retry is in
  // flight. A previous account's late landing must never reach the provider
  // (nor its retry write) under the new session.
  const currentUid = useRef(user?.uid ?? null);
  currentUid.current = user?.uid ?? null;

  useEffect(() => {
    syncErrorVersion.current += 1;
    setSyncError(null);
  }, [user?.uid]);

  /**
   * Fire-and-forget write that must still be VISIBLE when Firestore rejects
   * it: the failure raises a retryable Spanish notice (syncError) scoped to
   * the uid that started the write. `retry` replays the operation itself.
   */
  function persistInBackground(
    label: string,
    write: () => Promise<unknown>,
    retryWrite: () => Promise<unknown> = write
  ) {
    const ownerUid = user?.uid;
    // #488 write-side probe: pairs with the read-side poll probe. A flake
    // failure will now tell whether the projection write STARTED, FINISHED
    // or THREW — distinguishing a lost write from one that never ran.
    // Single flight: the ORIGINAL call is observed, never repeated.
    // #488 r2: every marker carries a ts= so the spec classifier can tell an
    // INTERRUPTED flight (threw) from one still IN FLIGHT (start without a
    // terminal marker inside the poll budget) or STUCK (unresolved past it).
    // Markers come from the shared builder — the string contract is pinned by
    // projectionProbe.test.ts, not by convention.
    if (import.meta.env.DEV) console.info(projectionProbeMarker("start", label));
    const flight = write().then(
      (value) => {
        if (import.meta.env.DEV) console.info(projectionProbeMarker("ok", label));
        return value;
      },
      (error) => {
        if (import.meta.env.DEV) console.info(projectionProbeMarker("threw", label, { err: error }));
        throw error;
      }
    );
    void flight.catch((error) => {
      console.error(`[Firestore] No se pudo ${label}:`, error);
      if (!ownerUid || currentUid.current !== ownerUid) return;
      const version = ++syncErrorVersion.current;
      setSyncError({ label, retry: async () => {
        if (currentUid.current !== ownerUid) return;
        await retryWrite();
        if (currentUid.current === ownerUid && syncErrorVersion.current === version) {
          setSyncError(null);
        }
      } });
    });
  }

  function requireAuthenticatedUser(): AppUser {
    if (!user) throw new Error("Inicia sesión para administrar tu tienda.");
    return user;
  }
  // Administrative state exists only in memory and is hydrated from Firestore
  // after Auth confirms a session. A signed-out provider never reads business
  // data from browser storage.
  // Payment records (#123): session-scoped cloud reads under each order's own
  // subcollection. Deliberately NOT part of the legacy local AppState — money
  // records are administrative data and live only in Firestore.
  const paymentUid = cloud && user ? user.uid : null;
  const paymentSession = useRef({ uid: paymentUid, generation: 0, mounted: true });
  if (paymentSession.current.uid !== paymentUid) {
    paymentSession.current.uid = paymentUid;
    paymentSession.current.generation += 1;
  }
  // #279 QA (MAYOR-4): payments cache per ORDER, gated by the order's
  // paymentsRevision — the position sweep only refetches orders whose money
  // evidence actually changed, so openings stay bounded instead of O(pedidos).
  // #279 QA (MAYOR-1): entries are keyed per order; consumers filter by store.
  const [paymentCache, setPaymentCache] = useState({
    uid: paymentUid,
    generation: paymentSession.current.generation,
    byOrder: {} as Record<string, { revision: number; payments: OrderPayment[] }>,
  });
  const paymentCacheRef = useRef(paymentCache);
  paymentCacheRef.current = paymentCache;
  const payments = paymentCache.uid === paymentUid && paymentCache.generation === paymentSession.current.generation
    ? Object.values(paymentCache.byOrder).flatMap((entry) => entry.payments) : [];
  useEffect(() => {
    setPaymentCache({ uid: paymentUid, generation: paymentSession.current.generation, byOrder: {} });
  }, [paymentUid]);
  useEffect(() => {
    paymentSession.current.mounted = true;
    return () => { paymentSession.current.mounted = false; paymentSession.current.generation += 1; };
  }, []);


  // When auth mode changes, load the appropriate source.
  useEffect(() => {
    let unsub: (() => void) | undefined;
    let active = true;
    if (user) {
      const generation = ++cloudLoadGeneration.current;
      const isCurrent = () => active && cloudLoadGeneration.current === generation && currentUid.current === user.uid;
      if (hydratedUid.current !== user.uid) {
        hydratedUid.current = user.uid;
        dispatch({ type: "REPLACE_STATE", state: emptyAppState() });
      }
      setCloudLoad({ uid: user.uid, status: "loading", error: null });
      const pendingSelection = pendingStoreSelection.current;
      const requestedStoreId = pendingSelection?.uid === user.uid
        ? pendingSelection.storeId
        : loadPreferredStoreId() ?? undefined;
      if (pendingSelection?.uid === user.uid) pendingStoreSelection.current = null;
      let subscribedStoreId: string | null = null;
      let hasHydrated = false;
      let listenerFailed = false;
      const publishCloudState = (raw: AppState) => {
        if (!isCurrent() || listenerFailed) return;
        if (raw.activeStoreId !== subscribedStoreId) return;
        const activeStores = raw.activeStoreId
          ? raw.stores.filter((store) => store.id === raw.activeStoreId)
          : [];
        const migratedActive = migrateCatalog({ ...raw, stores: activeStores });
        const stores = raw.stores.map((store) =>
          migratedActive.stores.find((candidate) => candidate.id === store.id) ?? store
        );
        const migrated = { ...migratedActive, stores, activeStoreId: raw.activeStoreId };
        const firstSnapshot = !hasHydrated;
        hasHydrated = true;
        if (firstSnapshot) {
          const writes: Promise<void>[] = [];
          for (const product of migrated.products) {
            const before = raw.products.find((item) => item.id === product.id);
            if (before !== product) writes.push(saveEntity(user, "products", product));
          }
          for (const category of migrated.categories) {
            if (!raw.categories.some((item) => item.id === category.id)) {
              writes.push(saveEntity(user, "categories", category));
            }
          }
          const migratedStores: Store[] = [];
          for (const store of migrated.stores) {
            const before = raw.stores.find((item) => item.id === store.id);
            if (before !== store) {
              writes.push(saveEntity(user, "stores", store));
              migratedStores.push(store);
            }
          }
          dispatch({ type: "REPLACE_STATE", state: migrated });
          setCloudLoad({ uid: user.uid, status: "ready", error: null });
          void (async () => {
            try {
              await Promise.all(writes);
              await Promise.all(
                migratedStores.map((store) =>
                  persistInBackground("publicar el catálogo", () =>
                    projectPublicForStore(
                      store,
                      migrated.products.filter((product) => product.storeId === store.id),
                      migrated.categories.filter((category) => category.storeId === store.id)
                    )
                  )
                )
              );
            } catch {
              // Background migration write failed — retried on next load.
            }
          })();
          return;
        }
        // Cloud snapshots reconcile per order (never clobber newer business
        // revisions or payment accumulators with a stale load) — the same
        // guarantee #177 gave the listener before the eradication merge.
        dispatch({ type: "REPLACE_CLOUD_STATE", state: migrated });
        setCloudLoad({ uid: user.uid, status: "ready", error: null });
      };
      loadCloudState(user, requestedStoreId)
        .then((initialState) => {
          // Auth or store selection can change while the directory is loading.
          if (!isCurrent()) return;
          subscribedStoreId = initialState.activeStoreId;
          let availableStores = initialState.stores;
          try {
            unsub = subscribeCloudState(
              user,
              initialState,
              publishCloudState,
              () => {
                if (isCurrent()) {
                  listenerFailed = true;
                  setCloudLoad({ uid: user.uid, status: "error", error: "No se pudieron actualizar tus tiendas. Revisa tu conexión e intenta de nuevo." });
                }
              },
              (stores) => {
                if (!isCurrent() || listenerFailed) return;
                const activeStillAccessible = subscribedStoreId && stores.some((store) => store.id === subscribedStoreId);
                const chooserOpen = !subscribedStoreId && availableStores.length > 0;
                availableStores = stores;
                // The initial directory listener can beat the active store's
                // entity snapshots. Don't turn an empty provider state with
                // known stores into the chooser before its preferred store is
                // hydrated; the reducer intentionally preserves an open chooser.
                if (hasHydrated) dispatch({ type: "REPLACE_STORES", stores });
                if (activeStillAccessible || chooserOpen) return;

                const preferred = loadPreferredStoreId();
                const nextStoreId = preferred && stores.some((store) => store.id === preferred)
                  ? preferred
                  : stores[0]?.id ?? null;
                if (nextStoreId === subscribedStoreId) return;
                subscribedStoreId = nextStoreId;
                cloudLoadGeneration.current += 1;
                pendingStoreSelection.current = { uid: user.uid, storeId: nextStoreId };
                savePreferredStoreId(nextStoreId);
                dispatch({ type: "SET_ACTIVE_STORE", storeId: nextStoreId ?? "" });
                setLoadAttempt((attempt) => attempt + 1);
              }
            );
          } catch {
            if (isCurrent()) setCloudLoad({ uid: user.uid, status: "error", error: "No se pudieron actualizar tus tiendas. Revisa tu conexión e intenta de nuevo." });
          }
        })
        .catch((error) => {
          if (!isCurrent()) return;
          console.error("[Firestore] No se pudo cargar la tienda:", error);
          setCloudLoad({ uid: user.uid, status: "error", error: "No se pudieron cargar tus tiendas. Revisa tu conexión e intenta de nuevo." });
        });
    } else {
      cloudLoadGeneration.current += 1;
      hydratedUid.current = null;
      pendingStoreSelection.current = null;
      dispatch({ type: "REPLACE_STATE", state: emptyAppState() });
      setCloudLoad({ uid: null, status: "idle", error: null });
    }
    return () => { active = false; unsub?.(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user?.uid, loadAttempt]);

  // Cloud: backfill legacy pendingInvites to their canonical form (one batched
  // write per store, only when something actually changes) so invitations
  // saved before reliable-member-invitations match the login reconciliation.
  useEffect(() => {
    if (!cloud || !user) return;
    for (const store of state.stores) {
      const invites = store.pendingInvites ?? [];
      const normalized = Array.from(new Set(invites.map(normalizeEmail)));
      if (normalized.length === invites.length && invites.every((e, i) => e === normalized[i])) continue;
      // #373: normalize against the FRESH list (never this tab's clone) and
      // write only the pendingInvites patch on both planes.
      persistInBackground("actualizar la sincronización de la tienda", async () => {
        const normalizedFresh = await normalizePendingInvitesTx(store.id);
        if (normalizedFresh) {
          dispatch({ type: "UPDATE_STORE", store: { ...store, pendingInvites: normalizedFresh, updatedAt: nowIso() } });
        }
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cloud, user?.uid, state.stores]);

  function persistEntity(name: "stores" | "products" | "categories" | "suppliers" | "purchases" | "customers" | "orders" | "expenses" | "points", entity: { id: string } & Record<string, unknown>): Promise<void> {
    const currentUser = requireAuthenticatedUser();
    return saveEntity(currentUser, name, entity).catch((error) => {
      // Log with context for debugging, then re-throw so callers can surface a
      // toast instead of lying with a success. See persist-entity-error-handling.
      console.error(`[Firestore] Error al guardar ${name} (${entity.id}):`, error);
      throw error;
    });
  }

  const stateStatus = cloud && cloudLoad.uid === user?.uid ? cloudLoad.status : cloud ? "loading" : "idle";
  const stateError = stateStatus === "error" ? cloudLoad.error : null;

  // #189: automatic compensation of saldo a favor (PO decision 2026-11-05 —
  // no per-application confirmation). Pure planning over the in-memory orders;
  // the write itself re-validates against the fresh docs inside its Firestore
  // transaction, so a stale plan aborts instead of inventing money and the
  // listener round-trip replans. ONE application per pass: each success lands
  // as a new state.orders identity and re-triggers this effect until the plan
  // is empty (idempotent by construction). Failures surface through the same
  // sync-error banner as any other write, with an idempotent retry.
  useEffect(() => {
    if (!cloud || !user || stateStatus !== "ready") return;
    for (const origin of state.orders) {
      if (origin.orderStatus === "cancelled" || creditAvailableCents(origin) <= 0) continue;
      const next = planCreditApplications(ordersForCustomer(state.orders, origin.storeId, origin.customerId))[0];
      if (!next) continue;
      persistInBackground("aplicar el saldo a favor", async () => {
        try {
          await applyCustomerCreditTx({
            entry: {
              id: uid("credit"),
              kind: "application",
              fromOrderId: next.fromOrderId,
              amountCents: next.amountCents,
              at: nowIso(),
              by: user.uid,
            },
            orderId: next.toOrderId,
            storeId: origin.storeId,
          });
        } catch (error) {
          // A stale plan aborting against fresher docs is EXPECTED under
          // concurrency (another pass already applied, or a concurrent cobro
          // changed the numbers): the listener round-trip replans. Money is
          // safe — surfacing this would only scare the operator.
          if (error instanceof Error && /cambió mientras se aplicaba/.test(error.message)) return;
          throw error;
        }
      });
      return; // one write per pass; its state update re-triggers the effect
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cloud, user?.uid, state.orders, stateStatus]);

  const value: StoreContextValue = {
    state,
    activeStore: state.stores.find((s) => s.id === state.activeStoreId) ?? null,
    cloud,
    stateStatus,
    stateError,
    retryStateLoad: () => {
      cloudLoadGeneration.current += 1;
      if (user) setCloudLoad({ uid: user.uid, status: "loading", error: null });
      setLoadAttempt((attempt) => attempt + 1);
    },
    financial,
    loadFinancialPosition: async () => {
      const storeId = state.activeStoreId;
      if (!storeId) return;
      const loadGeneration = ++financialLoadGeneration.current;
      const ownerUid = currentUid.current;
      setFinancial((prev) => ({ ...prev, status: "loading" }));
      try {
        // #279 QA (MAYOR-4): revision-gated incremental sweep — only orders
        // whose paymentsRevision moved since the last pass are refetched
        // (the first open pays the full cost once; openings afterwards read
        // only what changed). A mid-read revision race leaves the order
        // stale for the next round instead of failing the whole position.
        const cachedByOrder = paymentCacheRef.current.uid === paymentUid && paymentCacheRef.current.generation === paymentSession.current.generation
          ? paymentCacheRef.current.byOrder : {};
        const storeOrders = latestState.current.orders.filter((order) => order.storeId === storeId);
        const results = await Promise.all(
          storeOrders.map((order) =>
            cachedByOrder[order.id]?.revision === (order.paymentsRevision ?? 0)
              ? Promise.resolve(null)
              : fetchOrderPayments(order.id).catch(() => null)
          )
        );
        const [marker, cardPayments] = await Promise.all([
          ensureStoreFinancials(storeId),
          loadCardPayments(storeId),
        ]);
        if (loadGeneration !== financialLoadGeneration.current
          || latestState.current.activeStoreId !== storeId
          || currentUid.current !== ownerUid) return;
        setPaymentCache((prev) => {
          const base = prev.uid === paymentUid && prev.generation === paymentSession.current.generation ? { ...prev.byOrder } : {};
          for (const result of results) {
            if (result) base[result.order.id] = { revision: result.order.paymentsRevision ?? 0, payments: result.payments };
          }
          return { uid: paymentUid, generation: paymentSession.current.generation, byOrder: base };
        });
        setFinancial({ status: "ready", activatedAt: marker.activatedAt, cardPayments });
      } catch (error) {
        if (loadGeneration !== financialLoadGeneration.current
          || latestState.current.activeStoreId !== storeId
          || currentUid.current !== ownerUid) return;
        console.error("[Firestore] Error al cargar la posición financiera:", error);
        setFinancial((prev) => ({ ...prev, status: "error" }));
      }
    },
    registerCardPayment: async (input: { amountCents: number; date: string; note?: string }) => {
      const currentUser = requireAuthenticatedUser();
      const storeId = state.activeStoreId;
      if (!storeId) throw new Error("No hay una tienda activa.");
      await saveCardPayment({
        id: uid("cardpay"),
        storeId,
        date: input.date,
        amountCents: input.amountCents,
        ...(input.note ? { note: input.note } : {}),
        createdAt: nowIso(),
        createdBy: currentUser.uid,
      });
      const cardPayments = await loadCardPayments(storeId);
      setFinancial((prev) => ({ ...prev, cardPayments }));
    },
    syncError,
    dismissSyncError: () => { syncErrorVersion.current += 1; setSyncError(null); },
    draftOwnerId: user?.uid ?? "",
    authUser: user ?? null,
    payments,
    addStore: async (input) => {
      const currentUser = requireAuthenticatedUser();
      const store: Store = { ...input, id: uid("store"), createdAt: nowIso(), updatedAt: nowIso() };
      // Claim the slug first (throws SlugTakenError on global collision) so we
      // don't create a store whose catalog can't be published.
      await claimSlug(store.slug, store.id);
      const privateStore = storeWithMembership(store, currentUser);
      // Persist before exposing the store locally: a rejected private write
      // must not leave the frontend ahead of Firestore.
      await persistEntity("stores", privateStore);
      try {
        await projectPublicForStore(store, state.products, state.categories);
      } catch (error) {
        throw new PublicCatalogProjectionError(error);
      }
      savePreferredStoreId(store.id);
      pendingStoreSelection.current = { uid: currentUser.uid, storeId: store.id };
      cloudLoadGeneration.current += 1;
      setCloudLoad({ uid: currentUser.uid, status: "loading", error: null });
      dispatch({ type: "ADD_STORE", store: privateStore });
      setLoadAttempt((attempt) => attempt + 1);
      return privateStore;
    },
    updateStore: async (patch) => {
      requireAuthenticatedUser();
      const existing = state.stores.find((s) => s.id === patch.id);
      if (!existing) return;
      const store: Store = { ...existing, ...patch, updatedAt: nowIso() };
      const slugChanged = patch.slug !== undefined && patch.slug !== existing.slug;
      if (slugChanged) {
        // Rename: claim the new slug first (may throw SlugTakenError). The local
        // dispatch only runs if the claim succeeds, so a collision leaves nothing
        // half-renamed.
        await claimSlug(store.slug, store.id);
      }
      // Persist ONLY the patch. A full-object write replays every field of the
      // cached state, so a stale tab could clobber remote edits field by field
      // (the 2026-08 whatsapp + storefront overwrite). Merged `store` above is
      // still what drives claimSlug, the dispatch and the public projection.
      const persisted = stripUndefined({ ...patch, updatedAt: nowIso() }) as { id: string } & Record<string, unknown>;
      await persistEntity("stores", persisted);
      // Cloud state follows the private write. This prevents a rejected write
      // from leaving the UI ahead of Firestore; a later public projection error
      // still leaves the private store visible so the user can repair publishing.
      dispatch({ type: "UPDATE_STORE", store });
      {
        if (slugChanged) {
          // Remove the OLD public projection (storefront + products carrying the
          // old storeSlug) and release the old slug, so /catalogo/{oldSlug}
          // stops serving after the rename. unproject also releases the slug,
          // so no separate releaseSlug call is needed. No silent catch: a
          // failure must reach the caller, not strand the old catalog silently.
          await unprojectPublicForStore(existing);
        }
        // Always re-project: storefront content (hero, FAQ, contact, SEO) lives
        // in publicStores, so an edit with no slug change must still republish.
        // No silent catch (scalable-pricing): if the projection fails the caller
        // must SEE it — a private write that "succeeds" while the public price
        // stays stale is a false success. Repair paths: save again, or
        // "Republicar catálogo" (projection only, no private writes).
        try {
          await projectPublicForStore(store, state.products, state.categories);
        } catch (error) {
          throw new PublicCatalogProjectionError(error);
        }
      }
    },
    saveStorefront: async (storeId, storefront) => {
      const existing = state.stores.find((store) => store.id === storeId);
      if (!existing) throw new Error("No se encontró la tienda.");
      const updatedAt = nowIso();
      if (cloud) await saveStorefrontBatch(existing, storefront, updatedAt);
      dispatch({ type: "UPDATE_STORE", store: { ...existing, storefront, updatedAt } });
    },
    savePackaging: async (packaging) => {
      const existing = state.stores.find((store) => store.id === state.activeStoreId);
      if (!existing) throw new Error("No se encontró la tienda.");
      const updatedAt = nowIso();
      if (cloud) await saveStorePackaging(existing, packaging, updatedAt);
      dispatch({ type: "UPDATE_STORE", store: { ...existing, packaging, updatedAt } });
    },
    savePricingRules: async (pricingRules, ruleEvent) => {
      const existing = state.stores.find((store) => store.id === state.activeStoreId);
      if (!existing) throw new Error("No se encontró la tienda.");
      const updatedAt = nowIso();
      if (cloud) {
        await savePricingRules(existing, pricingRules, updatedAt);
        // #335 r2: a config change is its own event — it changed no price.
        if (ruleEvent && user) {
          await recordRuleChangeEvent(
            ruleChangeEvent({
              // m3: the doc id carries the store — two stores saving their
              // tier table in the same millisecond must never collide.
              intentId: `${existing.id}__${ruleEvent.categoryId ?? "tiers"}:${updatedAt}`,
              storeId: existing.id,
              categoryId: ruleEvent.categoryId,
              uid: user.uid,
              email: user.email,
              summary: ruleEvent.summary,
            })
          );
        }
      }
      // Local mirror with the same byTier-only overlay the transaction applies
      // server-side — never replace the whole config from this screen's clone.
      const merged: PricingRulesConfig = existing.pricingRules
        ? JSON.parse(JSON.stringify(existing.pricingRules))
        : { byTier: {} };
      merged.byTier = pricingRules.byTier ?? {};
      dispatch({ type: "UPDATE_STORE", store: { ...existing, pricingRules: merged, updatedAt } });
    },
    applyProductPrices: async (updates) => {
      const existing = state.stores.find((store) => store.id === state.activeStoreId);
      if (!existing) throw new Error("No se encontró la tienda.");
      const updatedAt = nowIso();
      if (cloud) {
        // #335 r2: uid enables the per-tier events for EFFECTIVE changes.
        await applyProductPricesBatch(existing, updates, updatedAt, user?.uid, user?.email);
        // Republish the PUBLIC catalog once from the freshest local products
        // merged with the new prices — projection prices mirror the private
        // doc; other public fields come from the live subscription state.
        const byId = new Map(updates.map((update) => [update.id, update.prices]));
        const nextProducts = state.products.map((p) =>
          p.storeId === existing.id && byId.has(p.id) ? { ...p, prices: { ...(p.prices ?? {}), ...byId.get(p.id) } } : p
        );
        try {
          await projectPublicForStore(existing, nextProducts, state.categories);
        } catch (error) {
          throw new PublicCatalogProjectionError(error);
        }
      }
      for (const update of updates) {
        const product = state.products.find((p) => p.id === update.id);
        if (product) {
          dispatch({ type: "UPDATE_PRODUCT", product: { ...product, prices: { ...(product.prices ?? {}), ...update.prices } } });
        }
      }
    },
    saveCategoryPricingRules: async (categoryId, rules, expectedSignature, ruleEvent) => {
      const existing = state.stores.find((store) => store.id === state.activeStoreId);
      if (!existing) throw new Error("No se encontró la tienda.");
      const updatedAt = nowIso();
      if (cloud) await saveCategoryPricingRules(existing, categoryId, rules, updatedAt, expectedSignature);
      // #335 M1: the strategy BAND TABLE is the rule config par excellence —
      // saving or resetting it must leave its own trail (like tier tables do).
      if (cloud && ruleEvent && user) {
        await recordRuleChangeEvent(
          ruleChangeEvent({
            intentId: `${existing.id}__cat_${categoryId}:${updatedAt}`,
            storeId: existing.id,
            categoryId,
            uid: user.uid,
            email: user.email,
            summary: ruleEvent.summary,
          })
        );
      }
      // Mirror the same category-scoped overlay locally (never a stale clone).
      const pricingRules: PricingRulesConfig = existing.pricingRules
        ? JSON.parse(JSON.stringify(existing.pricingRules))
        : { byTier: {} };
      pricingRules.byCategory = { ...(pricingRules.byCategory ?? {}) };
      if (rules === null) delete pricingRules.byCategory[categoryId];
      else pricingRules.byCategory[categoryId] = rules;
      dispatch({ type: "UPDATE_STORE", store: { ...existing, pricingRules, updatedAt } });
    },
    deleteStore: (storeId) => {
      const currentUser = requireAuthenticatedUser();
      const store = state.stores.find((s) => s.id === storeId);
      const wasActive = state.activeStoreId === storeId;
      const nextStoreId = wasActive ? state.stores.find((candidate) => candidate.id !== storeId)?.id ?? null : null;
      if (wasActive) {
        cloudLoadGeneration.current += 1;
        savePreferredStoreId(nextStoreId);
        pendingStoreSelection.current = { uid: currentUser.uid, storeId: nextStoreId };
        setCloudLoad({ uid: currentUser.uid, status: "loading", error: null });
      }
      dispatch({ type: "DELETE_STORE", storeId });
      if (wasActive && nextStoreId) setLoadAttempt((attempt) => attempt + 1);
      if (store) {
        // #375 (PO decision, 18-nov): retention with expulsion. Money evidence
        // (paid orders + payments + priceEvents) stays frozen, readable only by
        // platform. ONE sequential background job: the seal revokes the
        // membership, so every membership-gated cleanup write (entities,
        // Storage files, public projections) MUST land BEFORE it. The previous
        // fire-and-forget shape raced the seal (H1, code review 4def270).
        // Parity with the rules' delete guard: the rules judge KEY PRESENCE
        // ('paymentsReceivedCents' in resource.data — net-zero corrections stay
        // undeletable by design), and received purchases are NEVER deletable.
        // Anything the rules retain, the client must not even attempt.
        const moneyEvidence = (o: Order) => o.paymentsReceivedCents !== undefined
          || (o.deposit ?? 0) > 0 || o.installmentsReservedAt !== undefined
          || (o.deliveries?.length ?? 0) > 0 || o.inheritedDepositMaterialized === true
          || (o.creditAppliedCents ?? 0) > 0 || (o.creditConsumedCents ?? 0) > 0;
        const purchaseDeletable = (p: Purchase) => effectivePurchaseStatus(p) !== "received";
        const storeProducts = state.products.filter((p) => p.storeId === storeId);
        const storeCustomers = state.customers.filter((c) => c.storeId === storeId);
        const freeOrders = state.orders.filter((o) => o.storeId === storeId && !moneyEvidence(o));
        const storeSuppliers = state.suppliers.filter((x) => x.storeId === storeId);
        const storePurchases = state.purchases.filter((p) => p.storeId === storeId && purchaseDeletable(p));
        // Received purchases (or legacy status-less ones) are RETAINED with the
        // money evidence — the rules deny their delete to everyone, forever.
        persistInBackground("eliminar la tienda", async () => {
          try {
            // 1) Operational cleanup while the owner still passes the rules.
            // allSettled: a residual denial (e.g. a doc already deleted on a
            // retry) must NOT abort the chain — the seal (privacy: public catalog
            // off + membership expelled) proceeds; leftovers stay inaccessible
            // except platform, which is the retention doctrine. Idempotent retry.
            await Promise.allSettled([
              deleteEntity(currentUser, "stores", storeId),
              ...storeProducts.map((p) => deleteEntity(currentUser, "products", p.id)),
              ...storeCustomers.map((c) => deleteEntity(currentUser, "customers", c.id)),
              ...freeOrders.map((o) => deleteEntity(currentUser, "orders", o.id)),
              ...storeSuppliers.map((x) => deleteEntity(currentUser, "suppliers", x.id)),
              ...storePurchases.map((p) => deleteEntity(currentUser, "purchases", p.id)),
            ]);
            // Storage files (photos + supplier PII PDFs): best-effort, but BEFORE
            // the seal — storage rules also resolve membership from adminStores.
            await Promise.allSettled([
              ...storeProducts.map((p) => deleteProductImage(storeId, p.id)),
              ...storePurchases.filter((p) => p.documentPath).map((p) => deletePurchasePdf(p.documentPath!)),
            ]);
            // 2) Public projections off (still membership-gated).
            await unprojectPublicForStore(store);
            // 3) The seal LAST: expel every member and freeze pending invites.
            await retainStoreEvidence(currentUser, storeId);
          } finally {
            // Deleting the last active store has no nextStoreId to trigger the
            // normal selection reload. The current generation was invalidated
            // above, so reload the directory after cleanup or failure to leave
            // loading and discover any store added in the meantime.
            if (wasActive && !nextStoreId) setLoadAttempt((attempt) => attempt + 1);
          }
        });
      }
    },
    inviteMember: async (storeId, email) => {
      requireAuthenticatedUser();
      const store = state.stores.find((s) => s.id === storeId);
      if (!store) return "pending";
      const normalized = email.toLowerCase().trim();
      // Invite by canonical email only (#176): member identities are private,
      // so there is no email→uid directory lookup. The invitee reconciles
      // into memberUids on their own verified login (reconcilePendingInvites
      // + the inviteeJoinOk rule); both planes are saved by persistEntity.
      // #373: persist ONLY the membership patch (arrayUnion on both planes)
      // from the LIVE docs — a full-store write from this tab's clone would
      // expel concurrent members and revert storefront/pricing edits.
      const patch = await applyMembershipChangeTx(storeId, { kind: "invite", email: normalized });
      const updated = { ...store, ...patch, updatedAt: nowIso() };
      dispatch({ type: "UPDATE_STORE", store: updated });
      await sendInviteLink(normalized, store);
      return "pending";
    },
    removeMember: async (storeId, memberUid) => {
      requireAuthenticatedUser();
      const store = state.stores.find((s) => s.id === storeId);
      if (!store) return;
      // #373: arrayRemove on the live docs — members added concurrently survive.
      const patch = await applyMembershipChangeTx(storeId, { kind: "remove", memberUid });
      const updated = { ...store, ...patch, updatedAt: nowIso() };
      dispatch({ type: "UPDATE_STORE", store: updated });
    },
    transferStoreOwnership: async (storeId, memberUid) => {
      requireAuthenticatedUser();
      const store = state.stores.find((s) => s.id === storeId);
      if (!store) throw new Error("Tienda no encontrada.");
      // Identities are private (#176): the next owner is chosen among current
      // member uids (the UI lists them); no email→uid directory lookup.
      if (!(store.memberUids ?? []).includes(memberUid)) {
        throw new Error("Esa persona debe ser miembro de la tienda antes de recibirla.");
      }
      if (memberUid === store.ownerUid) return;
      // #373: the FRESH doc decides who may receive the store (the clone can
      // be hours old); only the ownership field is written.
      const patch = await applyMembershipChangeTx(storeId, { kind: "transfer", memberUid });
      const updated = { ...store, ...patch, updatedAt: nowIso() };
      dispatch({ type: "UPDATE_STORE", store: updated });
    },
    republishCatalog: async (storeId) => {
      requireAuthenticatedUser();
      const store = state.stores.find((s) => s.id === storeId);
      if (!store) return;
      await claimSlug(store.slug, store.id);
      try {
        await projectPublicForStore(
          store,
          state.products.filter((p) => p.storeId === storeId),
          state.categories.filter((c) => c.storeId === storeId)
        );
      } catch (error) {
        throw new PublicCatalogProjectionError(error);
      }
    },
    setActiveStore: (storeId) => {
      const currentUser = requireAuthenticatedUser();
      if (storeId && !state.stores.some((store) => store.id === storeId)) {
        throw new Error("No puedes seleccionar una tienda que no está disponible en tu cuenta.");
      }
      savePreferredStoreId(storeId);
      if (state.activeStoreId === storeId) return;
      cloudLoadGeneration.current += 1;
      pendingStoreSelection.current = { uid: currentUser.uid, storeId };
      setCloudLoad({ uid: currentUser.uid, status: "loading", error: null });
      dispatch({ type: "SET_ACTIVE_STORE", storeId: storeId ?? "" });
      setLoadAttempt((attempt) => attempt + 1);
    },
    upsertProduct: async (product, baseline) => {
      requireAuthenticatedUser();
      // #373: persist FIRST against the fresh doc (untouched stock/cost carry
      // concurrent receptions; intentional edits land as deltas) — the local
      // dispatch follows the SAVED truth, never a phantom.
      // #335 (merge): the price-change events ride the SAME transaction —
      // the trail never diverges from the price.
      const saved = await saveProductPreservingConcurrentTx(
        baseline ?? state.products.find((p) => p.id === product.id),
        product,
        user ?? undefined,
        product.updatedAt
      );
      dispatch({ type: state.products.some((p) => p.id === product.id) ? "UPDATE_PRODUCT" : "ADD_PRODUCT", product: saved });
      {
        const store = state.stores.find((s) => s.id === product.storeId);
        if (store) {
          // Rebuild against the post-dispatch product set so the catalog summary
          // reflects this save. state.products is pre-dispatch, so splice the
          // saved product in for the projection.
          const next = state.products.some((p) => p.id === product.id)
            ? state.products.map((p) => (p.id === product.id ? saved : p))
            : [...state.products, saved];
          // #489: the canonical adjustment is already committed. A public
          // projection failure must retry ONLY publication, never invite the
          // editor to replay its stock delta. Use the existing visible notice.
          persistInBackground("actualizar el catálogo público del producto guardado", () =>
            upsertPublicProduct(saved, store.slug, next, state.categories, store),
            async () => {
              const current = latestState.current;
              const currentStore = current.stores.find((s) => s.id === saved.storeId);
              const currentProduct = current.products.find((p) => p.id === saved.id && p.storeId === saved.storeId);
              if (!currentStore || !currentProduct) return;
              await upsertPublicProduct(currentProduct, currentStore.slug, current.products, current.categories, currentStore);
            }
          );
        }
      }
      return saved;
    },
    deleteProduct: async (productId) => {
      const currentUser = requireAuthenticatedUser();
      // Look up storeId before dispatch (the reducer drops the product).
      const product = state.products.find((p) => p.id === productId);
      const storeId = product?.storeId;
      const slug = product?.slug;
      dispatch({ type: "DELETE_PRODUCT", productId });
      {
        // Awaited so a Firestore rejection reaches the caller (the catalog's
        // delete dialog shows a Spanish error instead of a false success).
        await deleteEntity(currentUser, "products", productId);
        // Drop the detail doc + rebuild the catalog summary without this product.
        if (storeId && slug) {
          persistInBackground("publicar el catálogo", () => removePublicProductDoc(storeId, slug));
          const store = state.stores.find((s) => s.id === storeId);
          if (store) {
            const remaining = state.products.filter((p) => p.id !== productId);
            persistInBackground("publicar el catálogo", () => rebuildPublicCatalog(store.slug, storeId, remaining, store));
          }
        }
        if (product) persistInBackground("eliminar la foto del producto", () => deleteProductImage(product.storeId, productId));
      }
    },
    upsertCategory: async (category) => {
      requireAuthenticatedUser();
      const next = state.categories.some((c) => c.id === category.id)
        ? state.categories.map((c) => (c.id === category.id ? category : c))
        : [...state.categories, category];
      dispatch({ type: state.categories.some((c) => c.id === category.id) ? "UPDATE_CATEGORY" : "ADD_CATEGORY", category });
      await persistEntity("categories", category);
      // Category edits reshape the storefront's category list — rebuild the
      // public catalog projection so /catalogo/:slug reflects it.
      {
        const store = state.stores.find((s) => s.id === category.storeId);
        if (store) {
          persistInBackground("publicar el catálogo", () => projectPublicForStore(
            store,
            state.products.filter((p) => p.storeId === category.storeId),
            next.filter((c) => c.storeId === category.storeId)
          ));
        }
      }
    },
    deleteCategory: async (categoryId) => {
      const currentUser = requireAuthenticatedUser();
      const cat = state.categories.find((c) => c.id === categoryId);
      dispatch({ type: "DELETE_CATEGORY", categoryId });
      {
        await deleteEntity(currentUser, "categories", categoryId);
        if (cat) {
          const store = state.stores.find((s) => s.id === cat.storeId);
          if (store) {
            const remainingCats = state.categories.filter((c) => c.id !== categoryId);
            persistInBackground("publicar el catálogo", () => projectPublicForStore(
              store,
              state.products.filter((p) => p.storeId === cat.storeId),
              remainingCats
            ));
          }
        }
      }
    },
    upsertSupplier: async (supplier) => {
      requireAuthenticatedUser();
      dispatch({ type: state.suppliers.some((s) => s.id === supplier.id) ? "UPDATE_SUPPLIER" : "ADD_SUPPLIER", supplier });
      await persistEntity("suppliers", supplier);
    },
    deleteSupplier: async (supplierId) => {
      const currentUser = requireAuthenticatedUser();
      dispatch({ type: "DELETE_SUPPLIER", supplierId });
      await deleteEntity(currentUser, "suppliers", supplierId);
    },
    classifyPurchasePayment: async (purchase, classification) => {
      // #558: payment classification only — the per-ticket overlay is the
      // report-only field the rules accept on RECEIVED evidence (MAYOR-3
      // extension): date, costs, stock, tickets and append-only evidence stay
      // byte-identical; nothing here can touch inventory.
      const built: Purchase = {
        ...purchase,
        paymentMethod: classification.paymentMethod,
        ticketPaymentMethods: classification.ticketPaymentMethods,
        updatedAt: nowIso(),
      };
      await persistEntity("purchases", built as unknown as { id: string } & Record<string, unknown>);
      dispatch({ type: "UPDATE_PURCHASE", purchase: built });
      return built;
    },
    upsertPurchase: async (purchase, expectedRevision, baseline) => {
      requireAuthenticatedUser();
      // #373: persist-first with the revision contract — a save from a stale
      // clone is REJECTED (the caller surfaces it) instead of silently winning,
      // and the local dispatch follows the SAVED truth.
      const saved = await savePurchaseTx(purchase, expectedRevision ?? purchase.revision ?? null, baseline);
      dispatch({ type: state.purchases.some((p) => p.id === purchase.id) ? "UPDATE_PURCHASE" : "ADD_PURCHASE", purchase: saved });
      return saved;
    },
    createDraftProductsForPurchase: async (products, purchase) => {
      requireAuthenticatedUser();
      // One writeBatch: products + purchase in the same commit; an error
      // leaves everything untouched and re-throws (no local dispatch yet).
      await createDraftProductsForPurchaseTx(products, purchase);
      dispatch({ type: "BULK_CREATE_FOR_PURCHASE", products, purchase });
    },
    deletePurchase: (purchaseId) => {
      const currentUser = requireAuthenticatedUser();
      // A received purchase is inventory evidence: deleting it would strand
      // stock that entered through it. Block it (no reversals in V1).
      const purchase = state.purchases.find((p) => p.id === purchaseId);
      if (purchase && effectivePurchaseStatus(purchase) === "received") return;
      dispatch({ type: "DELETE_PURCHASE", purchaseId });
      {
        persistInBackground("eliminar la compra", () => deleteEntity(currentUser, "purchases", purchaseId));
        // Retention policy: the PDF lives while its purchase does.
        const paths = new Set([purchase?.documentPath, ...(purchase?.tickets ?? []).map((ticket) => ticket.documentPath)].filter((path): path is string => !!path && path.startsWith(`purchases/${purchase?.storeId}/`)));
        for (const path of paths) {
          deletePurchasePdf(path).catch((e) =>
            console.error(`[Storage] No se pudo borrar el PDF de la compra ${purchaseId}:`, e)
          );
        }
      }
    },
    receivePurchase: async (purchase) => {
      requireAuthenticatedUser();
      // Both guards BEFORE any effect: legacy (status undefined) already
      // applied stock when it was saved, and receivedAt marks a prior receive.
      if (effectivePurchaseStatus(purchase) === "received" || purchase.receivedAt != null) {
        return "already";
      }
      // Transactional in Firestore: stock + purchase in ONE commit, with the
      // legacy/receivedAt guards re-checked inside.
      let result: Awaited<ReturnType<typeof receivePurchaseTx>>;
      try {
        result = await receivePurchaseTx(purchase.id);
      } catch (e) {
        if (e instanceof PurchaseAlreadyReceived) return "already";
        throw e;
      }
      // Reconcile in-memory state only after the transaction commits, from
      // the EXACT updates it applied (#265) — the local weighted-average
      // approximation diverged from the persisted latest_purchase cost.
      const at = nowIso();
      const receivedProducts = receivedProductsFromStockUpdates(state.products, result.stockUpdates, at);
      // #124: color receptions carry their variants array — apply it to the
      // in-memory design too, or the shelf (and the republished signal) would
      // show the pre-reception stock all session.
      if (result.variantUpdates) {
        for (const update of result.variantUpdates.values()) {
          const current = state.products.find((p) => p.id === update.productId);
          if (!current) continue;
          const merged = { ...current, variants: update.variants, updatedAt: at };
          if (!receivedProducts.some((p) => p.id === merged.id)) receivedProducts.push(merged);
        }
      }
      for (const product of receivedProducts) {
        dispatch({ type: "UPDATE_PRODUCT", product });
      }
      dispatch({ type: "UPDATE_PURCHASE", purchase: { ...purchase, status: "received", receivedAt: at, updatedAt: at } });
      // #229: the public availability signal follows the reception without a
      // manual republish; a failure never reverts the received purchase.
      {
        const store = state.stores.find((st) => st.id === purchase.storeId);
        if (store) {
          const nextProducts = state.products.map(
            (p) => receivedProducts.find((r) => r.id === p.id) ?? p
          );
          persistInBackground("actualizar la disponibilidad pública", () =>
            republishStockSignals(
              store,
              nextProducts,
              state.categories,
              receivedProducts.map((p) => p.id)
            )
          );
        }
      }
      return "received";
    },
    adjustReceivedPurchase: async (purchase, expense) => {
      if (!cloud || !user) {
        throw new Error("Inicia sesión y conecta Firebase para guardar el gasto.");
      }
      // The transaction is the single authority: it re-reads the canonical
      // purchase and enforces received + latest_purchase before appending.
      const updated = await appendPurchaseExpenseTx(purchase.id, expense);
      dispatch({ type: "UPDATE_PURCHASE", purchase: updated });
      return updated;
    },
    upsertCustomer: async (customer) => {
      await persistEntity("customers", customer);
      dispatch({ type: state.customers.some((c) => c.id === customer.id) ? "UPDATE_CUSTOMER" : "ADD_CUSTOMER", customer });
    },
    deleteCustomer: async (customerId) => {
      const currentUser = requireAuthenticatedUser();
      dispatch({ type: "DELETE_CUSTOMER", customerId });
      await deleteEntity(currentUser, "customers", customerId);
    },
    upsertOrder: async (order, options) => {
      const currentUser = requireAuthenticatedUser();
      // Canonical v2 snapshot before it touches either store: migration +
      // paymentStatus derivation in one place for every caller.
      const nextOrder = {
        ...migrateOrder(order),
        paymentStatus: paymentStatusForOrder(order),
      };
      const prev = state.orders.find((o) => o.id === order.id);
      // #165: replacing or removing an agreed plan keeps the previous one
      // verbatim as evidence — post-payment edits never erase the agreement.
      if (prev?.installments && !sameInstallmentPlan(prev.installments, nextOrder.installments)) {
        nextOrder.installmentsHistory = [
          ...(nextOrder.installmentsHistory ?? []),
          { ...prev.installments, replacedAt: nowIso() },
        ];
      }
      // #168: the money truth travels on the order doc — a local save carries
      // the accumulator through verbatim so an edit can never wipe received
      // money, mirroring the cloud transaction's doc reconciliation.
      if (prev?.paymentsReceivedCents != null) nextOrder.paymentsReceivedCents = prev.paymentsReceivedCents;
      if (prev?.inheritedDepositMaterialized) nextOrder.inheritedDepositMaterialized = true;
      const docMoney = {
        accumulatorCents: Math.max(prev?.paymentsReceivedCents ?? 0, nextOrder.paymentsReceivedCents ?? 0),
        receivedCents: Math.max(docReceivedCents(prev ?? {}), docReceivedCents(nextOrder)),
      };
      // #165/#168 (local mode parity): the cloud tx enforces these on the doc;
      // the legacy local branch follows the SAME rules — conversion with money
      // received marks the reservation, and delivering with a saldo requires
      // the operator's explicit confirmation (PO 2026-11-03 R9).
      if (nextOrder.installments && !prev?.installments && docMoney.receivedCents > 0 && !nextOrder.installmentsReservedAt) {
        nextOrder.installmentsReservedAt = nowIso();
      }
      if (
        effectiveOrderStatus(nextOrder) === "delivered" &&
        (!prev || effectiveOrderStatus(prev) !== "delivered") &&
        deliveryWithBalanceBlocked(nextOrder, docMoney)
      ) {
        // #268 review F1: the amount Fer confirms and the doc stamps must be
        // the SAME effective-net figure the gate used one line above — never
        // the historical total minus cash (incidents/credit overestimated it).
        const uncovered = uncoveredBalanceCents(nextOrder, docMoney);
        if (!options?.confirmDeliveredWithBalance) {
          throw new DeliveryWithBalanceError(uncovered);
        }
        nextOrder.deliveredWithBalanceCents = uncovered;
        nextOrder.deliveredWithBalanceConfirmedAt = nowIso();
        nextOrder.deliveredWithBalanceConfirmedBy = user?.uid ?? "local";
      }
      const deltas = reservationDeltasForOrderChange(prev, nextOrder);
      const stockAt = nowIso();
      const stockWrites: Product[] = [];
      for (const [productId, delta] of deltas) {
        const product = state.products.find((p) => p.id === productId && p.storeId === order.storeId);
        if (product && typeof product.quantityOnHand === "number") {
          stockWrites.push({ ...product, quantityOnHand: product.quantityOnHand + delta, updatedAt: stockAt });
        }
      }
      // Cloud: ONE transaction (order + every stock delta). Deltas are applied
      // RELATIVE to the canonical quantities re-read inside the transaction, so
      // concurrent orders on another device can't be silently overwritten; a
      // stale edit of THIS order aborts with StaleOrderError. Local state
      // commits only on success, so a failed save leaves no phantom order and
      // the retry the toast invites replays the FULL delta set.
      // #552: an EXPLICIT expectedRevision (even null — "I believe I'm
      // creating") is the caller's contract; ?? would swallow that null and
      // substitute the shell's revision, turning a recoverable already-saved
      // create into a misleading cross-device conflict.
      const callerRevision = options && "expectedRevision" in options ? options.expectedRevision : undefined;
      const result = await saveOrderWithStockTx(
        currentUser,
        nextOrder,
        callerRevision !== undefined ? callerRevision : prev ? (order.revision ?? 0) : null,
        options?.mutationId ?? uid("mutation"),
        {
          confirmDeliveredWithBalance: options?.confirmDeliveredWithBalance,
          ...(options?.depositCorrectionNote ? { depositCorrectionNote: options.depositCorrectionNote } : {}),
        }
      );
      const reservedProducts: Product[] = [];
      for (const update of result.stock) {
        const product = state.products.find((p) => p.id === update.productId);
        if (product) {
          const next = { ...product, quantityOnHand: update.quantityOnHand, updatedAt: result.order.updatedAt };
          reservedProducts.push(next);
          dispatch({ type: "UPDATE_PRODUCT", product: next });
        }
      }
      // #124/H1-twin: the order save also moved COLOR shelves — reconcile
      // them into memory (and the republish set) exactly like product-level
      // stock; otherwise the per-color shelf and the public signal stay stale
      // all session.
      if (result.variantStock) {
        for (const variantUpdate of result.variantStock) {
          const product = state.products.find((p) => p.id === variantUpdate.productId);
          if (!product) continue;
          const already = reservedProducts.find((p) => p.id === product.id);
          const next = {
            ...(already ?? product),
            variants: variantUpdate.variants,
            updatedAt: result.order.updatedAt,
          };
          const index = reservedProducts.findIndex((p) => p.id === product.id);
          if (index >= 0) reservedProducts[index] = next;
          else reservedProducts.push(next);
          dispatch({ type: "UPDATE_PRODUCT", product: next });
        }
      }
      dispatch({ type: prev ? "UPDATE_ORDER" : "ADD_ORDER", order: result.order });
      // #229: reserved/released pieces update the public signal too.
      if (reservedProducts.length > 0) {
        const store = state.stores.find((st) => st.id === order.storeId);
        if (store) {
          const nextProducts = state.products.map((p) => reservedProducts.find((r) => r.id === p.id) ?? p);
          persistInBackground("actualizar la disponibilidad pública", () =>
            republishStockSignals(
              store,
              nextProducts,
              state.categories,
              reservedProducts.map((p) => p.id)
            )
          );
        }
      }
      // #189: a valid cancellation restitutes the saldo a favor this order had
      // consumed (PO decision 2026-11-05). The reconcile effect above then
      // re-applies the returned credit to the next pending order, if any.
      // Best-effort by design (unlike deletion's awaited fail-closed release):
      // the order is already saved as cancelled; a failed restitution surfaces
      // through the sync-error banner with its retry and blocks nothing else.
      if (result.order.orderStatus === "cancelled" && prev && prev.orderStatus !== "cancelled") {
        persistInBackground("restituir el saldo a favor", () =>
          releaseCustomerCreditTx({ orderId: order.id, storeId: order.storeId, by: currentUser.uid }));
      }
      return result.order;
    },
    deleteOrder: async (orderId, expectedRevision) => {
      const currentUser = requireAuthenticatedUser();
      // Release the held stock and remove the order atomically (cancelling a
      // delivered sale also returns the goods — see reservationDeltas*).
      const existing = state.orders.find((o) => o.id === orderId);
      if (existing && (existing.revision ?? 0) !== expectedRevision) throw new StaleOrderError();
      if (!existing) throw new Error("No se encontró el pedido.");
      // #189: an order that consumed saldo a favor restitutes it BEFORE the
      // document goes away — awaited, fail-closed: without this the origin's
      // creditConsumed mirror would overstate consumption forever.
      // #363: the release bumps `revision` (stale editors must fail closed), so
      // the deletion continues with the FRESH revision — our own bump must not
      // look like a foreign edit. A truly foreign edit still fails below.
      let revision = expectedRevision;
      if ((existing.creditAppliedCents ?? 0) > 0) {
        await releaseCustomerCreditTx({ orderId, storeId: existing.storeId, by: currentUser.uid, reason: "deletion" });
        const fresh = await getOrderFreshRevision(orderId);
        if (fresh != null) revision = fresh;
      }
      const updates = await deleteOrderWithStockTx(currentUser, orderId, revision);
      const releasedProducts: Product[] = [];
      for (const update of updates) {
        const product = state.products.find((p) => p.id === update.productId);
        if (product) {
          const next = { ...product, quantityOnHand: update.quantityOnHand, updatedAt: nowIso() };
          releasedProducts.push(next);
          dispatch({ type: "UPDATE_PRODUCT", product: next });
        }
      }
      // #124: released COLOR shelves reconcile in memory too (same discipline
      // as product-level releases and the republish below).
      if (updates.variantStock) {
        for (const variantUpdate of updates.variantStock) {
          const product = state.products.find((p) => p.id === variantUpdate.productId);
          if (!product) continue;
          const index = releasedProducts.findIndex((p) => p.id === product.id);
          const next = { ...(index >= 0 ? releasedProducts[index] : product), variants: variantUpdate.variants, updatedAt: nowIso() };
          if (index >= 0) releasedProducts[index] = next;
          else releasedProducts.push(next);
          dispatch({ type: "UPDATE_PRODUCT", product: next });
        }
      }
      dispatch({ type: "DELETE_ORDER", orderId });
      // #229: released pieces become publicly available again.
      if (releasedProducts.length > 0) {
        const store = state.stores.find((st) => st.id === existing.storeId);
        if (store) {
          const nextProducts = state.products.map((p) => releasedProducts.find((r) => r.id === p.id) ?? p);
          persistInBackground("actualizar la disponibilidad pública", () =>
            republishStockSignals(
              store,
              nextProducts,
              state.categories,
              releasedProducts.map((p) => p.id)
            )
          );
        }
      }
    },
    loadOrderPayments: async (orderId) => {
      if (!cloud || !user || paymentSession.current.uid !== user.uid) return;
      const generation = paymentSession.current.generation;
      const result = await fetchOrderPayments(orderId);
      if (!paymentSession.current.mounted || paymentSession.current.uid !== user.uid || paymentSession.current.generation !== generation) return;
      setPaymentCache((prev) => {
        const base = prev.uid === user.uid && prev.generation === generation ? prev.byOrder : {};
        return {
          uid: user.uid, generation,
          byOrder: {
            ...base,
            [orderId]: {
              revision: Math.max(base[orderId]?.revision ?? 0, result.order.paymentsRevision ?? 0),
              payments: mergePayments(base[orderId]?.payments ?? [], result.payments),
            },
          },
        };
      });
      dispatch({ type: "APPLY_ORDER_PAYMENTS", order: result.order });
    },
    registerOrderPayment: async (order, input) => {
      if (!cloud || !user) throw new Error("Registrar cobros requiere iniciar sesión.");
      if (paymentSession.current.uid !== user.uid) throw new Error("La sesión cambió. Vuelve a abrir el pedido.");
      const generation = paymentSession.current.generation;
      const record = input.kind === "payment"
        ? buildPaymentRecord(order, input, user.uid) : buildAdjustmentRecord(order, input, user.uid);
      const result = await registerOrderPaymentTx(
        record,
        input.kind === "payment" ? input.inherited : undefined
      );
      if (!paymentSession.current.mounted || paymentSession.current.uid !== user.uid || paymentSession.current.generation !== generation) return;
      setPaymentCache((prev) => {
        const base = prev.uid === user.uid && prev.generation === generation ? prev.byOrder : {};
        return {
          uid: user.uid, generation,
          byOrder: {
            ...base,
            [order.id]: {
              revision: Math.max(base[order.id]?.revision ?? 0, result.order.paymentsRevision ?? 0),
              // Per-call receipts MERGE into the order's entry: a late or
              // out-of-order response still contributes its evidence without
              // erasing the rest.
              payments: mergePayments(base[order.id]?.payments ?? [], result.payments),
            },
          },
        };
      });
      // Canonical amounts replace a versioned snapshot; a retried receipt is
      // never added to the local accumulator and late responses cannot undo it.
      dispatch({ type: "APPLY_ORDER_PAYMENTS", order: result.order });
    },
    // #455 r5: date the TOTAL anticipo captured at creation (no cobro will
    // ever ride it) — materializes the inherited receipt with the operator's
    // date/method and births the accumulator from it.
    materializeInheritedDeposit: async (order, input) => {
      if (!cloud || !user) throw new Error("Registrar el anticipo requiere iniciar sesión.");
      const result = await materializeInheritedDepositTx({
        orderId: order.id,
        storeId: order.storeId,
        input,
        by: user.uid,
      });
      dispatch({ type: "APPLY_ORDER_PAYMENTS", order: result.order });
    },
    // #203: after-sales ficha. Both actions AWAIT their transaction and throw
    // so the sheet can toast real failures (nothing is faked as saved); the
    // product effects (quarantine/stock) land through the store listeners.
    openIncident: async (order, incident) => {
      const currentUser = requireAuthenticatedUser();
      const updated = await openIncidentTx({
        orderId: order.id,
        storeId: order.storeId,
        incident: { ...incident, events: [{ id: uid("iev"), kind: "opened", at: nowIso(), by: currentUser.uid }] },
      });
      dispatch({ type: "UPDATE_ORDER", order: updated });
    },
    registerDelivery: async (order, delivery, options) => {
      const currentUser = requireAuthenticatedUser();
      const updated = await registerDeliveryTx({
        orderId: order.id,
        storeId: order.storeId,
        confirmDeliveredWithBalance: options?.confirmDeliveredWithBalance,
        delivery: {
          id: delivery.id,
          orderId: order.id,
          storeId: order.storeId,
          deliveredAt: delivery.deliveredAt,
          recordedAt: nowIso(),
          by: currentUser.uid,
          lines: delivery.lines,
        },
      });
      dispatch({ type: "UPDATE_ORDER", order: updated });
      return updated;
    },
    confirmRanking: async (input) => {
      const currentUser = requireAuthenticatedUser();
      const previous = (state.rankingConfirmations ?? [])
        .filter((c) => c.storeId === input.storeId && c.year === input.year && c.month === input.month)
        .sort((a, b) => b.revision - a.revision)[0];
      const revision = (previous?.revision ?? 0) + 1;
      const confirmation: RankingConfirmation = {
        id: rankingConfirmationId(input.storeId, input.year, input.month, revision),
        storeId: input.storeId,
        year: input.year,
        month: input.month,
        entries: input.entries,
        tieResolutions: input.tieResolutions,
        revision,
        ...(revision > 1 && input.revisionMotive ? { revisionMotive: input.revisionMotive } : {}),
        confirmedBy: currentUser.uid,
        ...(currentUser.email ? { confirmedByEmail: currentUser.email } : {}),
        confirmedAt: nowIso(),
      };
      // Persist first; the dispatch follows the SAVED truth (#373 discipline).
      await saveRankingConfirmationTx(confirmation);
      dispatch({ type: "ADD_RANKING_CONFIRMATION", confirmation });
    },
    confirmSupplierLink: async (input) => {
      const currentUser = requireAuthenticatedUser();
      // Persist first; the dispatch follows the SAVED truth (#373 discipline).
      const link = await confirmSupplierLinkTx({ ...input, confirmedBy: currentUser.uid });
      dispatch({ type: "UPSERT_SUPPLIER_LINK", link });
    },
    revokeSupplierLink: async (storeId, supplierId, code) => {
      requireAuthenticatedUser();
      await revokeSupplierLinkTx(storeId, supplierId, code);
      dispatch({ type: "REMOVE_SUPPLIER_LINK", id: linkDocId(storeId, supplierId, code) });
    },
    applyIncidentEvent: async (order, incidentId, event, extra) => {
      const currentUser = requireAuthenticatedUser();
      const result = await applyIncidentEventTx({
        orderId: order.id,
        storeId: order.storeId,
        incidentId,
        event: { ...event, at: nowIso(), by: currentUser.uid },
        resolution: extra?.resolution,
        replacement: extra?.replacement,
      });
      dispatch({ type: "UPDATE_ORDER", order: result.order });
      // #364: incident stock movements (replacement out, piece back to sale)
      // update the public catalog signal too — same as receptions (#229); a
      // failure never reverts the incident event.
      if (result.changedProductIds.length > 0) {
        const store = state.stores.find((st) => st.id === order.storeId);
        if (store) {
          persistInBackground("actualizar la disponibilidad pública", () =>
            republishStockSignals(store, state.products, state.categories, result.changedProductIds)
          );
        }
      }
    },
    // #184 loose expenses: register/classify; assignment and consumption run
    // through their transactions and land via the entity listeners.
    savePoint: async (point) => {
      requireAuthenticatedUser();
      const created = await savePointIdentityTrusted({
        action: "create", storeId: point.storeId, pointId: point.id, name: point.name,
        ...(point.priceTierId ? { priceTierId: point.priceTierId } : {}),
      });
      if (!created) throw new Error("No se pudo confirmar el alta del punto.");
      dispatch({ type: "UPSERT_POINT", point: created });
    },
    renamePoint: async (input) => {
      requireAuthenticatedUser();
      const point = await savePointIdentityTrusted({ action: "rename", ...input });
      if (!point) return false;
      dispatch({ type: "UPSERT_POINT", point });
      return true;
    },
    convertOrderToFirstSurtido: async (params) => {
      requireAuthenticatedUser();
      return convertOrderToFirstSurtidoTx(params);
    },
    registerPointCut: async (params) => {
      requireAuthenticatedUser();
      return registerPointCutTrusted(params);
    },
    registerPointCutPayment: async (params) => {
      requireAuthenticatedUser();
      return registerPointCutPaymentTrusted(params);
    },
    annulPointCut: async (params) => {
      requireAuthenticatedUser();
      return annulPointCutTrusted(params);
    },
    correctPointCut: async (params) => {
      requireAuthenticatedUser();
      return correctPointCutTrusted(params);
    },
    stockPoint: async (params) => {
      requireAuthenticatedUser();
      const result = await stockPointTrusted(params);
      // #524: warehouse stock moved — keep the public catalog's availability
      // in step (retryable alone through the sync notice, never blocking the
      // movement itself).
      const store = state.stores.find((candidate) => candidate.id === params.storeId);
      if (store && result.stocked) {
        const changed = [...new Set(params.lines.map((line) => line.productId))];
        persistInBackground("actualizar la disponibilidad pública", () =>
          republishStockSignals(store, state.products, state.categories, changed)
        );
      }
      return result;
    },
    withdrawFromPoint: async (params) => {
      requireAuthenticatedUser();
      const result = await withdrawFromPointTrusted(params);
      const store = state.stores.find((candidate) => candidate.id === params.storeId);
      if (store && result.withdrawn) {
        const changed = [...new Set(params.lines.map((line) => line.productId))];
        persistInBackground("actualizar la disponibilidad pública", () =>
          republishStockSignals(store, state.products, state.categories, changed)
        );
      }
      return result;
    },
    // #524 Exhibidores: operational registry — no stock, no public catalog
    // projection, no money path. The pieces land via the entity listeners.
    deliverPointExhibitors: async (params) => {
      requireAuthenticatedUser();
      return deliverExhibitorsTrusted(params);
    },
    confirmExhibitorCost: async (params) => {
      requireAuthenticatedUser();
      return confirmExhibitorCostTrusted(params);
    },
    withdrawPointExhibitors: async (params) => {
      requireAuthenticatedUser();
      return withdrawExhibitorsTrusted(params);
    },
    saveExpense: async (expense) => {
      requireAuthenticatedUser();
      const existing = state.expenses.find((candidate) => candidate.id === expense.id);
      if (existing) {
        // The original amount/date are evidence — never rewritten by an edit.
        const updated = { ...expense, amount: existing.amount, date: existing.date, createdAt: existing.createdAt, updatedAt: nowIso() };
        await persistEntity("expenses", updated);
        dispatch({ type: "UPDATE_EXPENSE", expense: updated });
        return;
      }
      const created = { ...expense, createdAt: nowIso(), updatedAt: nowIso() };
      await persistEntity("expenses", created);
      dispatch({ type: "ADD_EXPENSE", expense: created });
    },
    deleteExpense: async (expenseId) => {
      const currentUser = requireAuthenticatedUser();
      const existing = state.expenses.find((candidate) => candidate.id === expenseId);
      if (!existing) return;
      if ((existing.assignments ?? []).length > 0 || (existing.supply?.consumptions ?? []).length > 0) {
        throw new Error("Este gasto ya tiene asignaciones o consumos registrados; no se puede borrar.");
      }
      await deleteEntity(currentUser, "expenses", expenseId);
      dispatch({ type: "DELETE_EXPENSE", expenseId });
    },
    assignExpense: async (expense, assignment, purchaseExpense) => {
      const currentUser = requireAuthenticatedUser();
      await assignExpenseTx({
        expenseId: expense.id,
        storeId: expense.storeId,
        assignment: { ...assignment, at: nowIso(), by: currentUser.uid },
        ...(purchaseExpense ? { purchaseExpense } : {}),
      });
    },
    consumeSupply: async (expense, consumption, description) => {
      const currentUser = requireAuthenticatedUser();
      await consumeSupplyTx({
        expenseId: expense.id,
        storeId: expense.storeId,
        consumption: { ...consumption, at: nowIso(), by: currentUser.uid },
        ...(description ? { description } : {}),
      });
    },
  };

  return <StoreContext.Provider value={value}>{children}</StoreContext.Provider>;
}

// New cloud stores carry ownerUid + memberUids for the signed-in creator.
function storeWithMembership(store: Store, user: AppUser): Store & { ownerUid?: string; memberUids?: string[] } {
  return { ...store, ownerUid: user.uid, memberUids: [user.uid] };
}

export function emptyAppState(): AppState {
  return { stores: [], activeStoreId: null, products: [], categories: [], suppliers: [], purchases: [], customers: [], orders: [], expenses: [],
  points: [],
  pointEntries: [],
  pointOperations: [],
  pointExhibitors: [], supplierLinks: [] };
}

export function useStore(): StoreContextValue {
  const ctx = useContext(StoreContext);
  if (!ctx) throw new Error("useStore must be used inside <StoreProvider>");
  return ctx;
}

// New-entity factories with ids/timestamps prefilled, for forms.
export function newProduct(storeId: string): Product {
  const now = nowIso();
  return { id: uid("prod"), storeId, name: "", sku: "", category: "other", isPublic: false, status: "draft", createdAt: now, updatedAt: now };
}
export function newCategory(storeId: string, slug: string): Category {
  const now = nowIso();
  return {
    id: `${storeId}__${slug}`,
    storeId,
    name: "",
    slug,
    sortOrder: 0,
    active: true,
    createdAt: now,
    updatedAt: now,
  };
}
export function newCustomer(storeId: string): Customer {
  const now = nowIso();
  return { id: uid("cust"), storeId, name: "", createdAt: now, updatedAt: now };
}
export function newOrder(storeId: string): Order {
  const now = nowIso();
  return {
    id: uid("order"), storeId, customerId: "", items: [], deposit: 0,
    orderStatus: "asked", paymentStatus: "unpaid", schemaVersion: CURRENT_ORDER_SCHEMA_VERSION,
    createdAt: now, updatedAt: now,
  };
}
export function newSupplier(storeId: string): Supplier {
  const now = nowIso();
  return { id: uid("supplier"), storeId, name: "", createdAt: now, updatedAt: now };
}
export function newPurchase(storeId: string): Purchase {
  const now = nowIso();
  return { id: uid("purchase"), storeId, date: todayIso(), lines: [], subtotal: 0, totalConfirmed: 0, status: "draft", origin: "manual", tickets: [{ id: uid("pt"), totalConfirmed: 0 }], costingMethod: "latest_purchase", createdAt: now, updatedAt: now };
}
