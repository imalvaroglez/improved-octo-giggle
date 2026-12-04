import { readFileSync } from "node:fs";
import { initializeTestEnvironment, type RulesTestContext, type RulesTestEnvironment } from "@firebase/rules-unit-testing";
import { deleteDoc, doc, getDoc, setDoc, updateDoc } from "firebase/firestore";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Category, Product, Store } from "../../types";
import { FIREBASE_DEV_PROJECT_ID } from "./projectIds";
import { segmentDocId } from "../../lib/publicCatalogSegments";

type TestFirestore = ReturnType<RulesTestContext["firestore"]>;
const config = vi.hoisted(() => ({ db: null as TestFirestore | null, auth: { currentUser: { uid: "stock-member" } } }));
vi.mock("./config", () => ({ getFirebase: () => config }));
import {
  PublicCatalogConflictError,
  PurchaseAlreadyReceived,
  projectPublicForStore,
  receivePurchaseTx,
  rebuildPublicCatalog,
  republishStockSignals,
  rollbackPublicCatalog,
  upsertPublicProduct,
} from "./firestoreData";

const store: Store = {
  id: "stock-test", name: "Tienda de prueba", slug: "stock-test", type: "inventory_tiered",
  createdAt: "", updatedAt: "", defaultTierId: "t_retail",
};
const product: Product = {
  id: "stock-watch", storeId: store.id, name: "Reloj de prueba", category: "other",
  slug: "reloj", status: "published", isPublic: true, quantityOnHand: 0, cost: 20,
  prices: { t_retail: 80 }, createdAt: "", updatedAt: "",
};
const productPath = "products/stock-watch";
const detailPath = "publicProducts/stock-test__reloj";
const purchasePath = "purchases/stock-test";
let env: RulesTestEnvironment;
let db: TestFirestore;

describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)("stock projection with Firestore rules", () => {
  beforeAll(async () => {
    env = await initializeTestEnvironment({
      projectId: FIREBASE_DEV_PROJECT_ID,
      firestore: { rules: readFileSync("firestore.rules", "utf8") },
    });
    db = env.authenticatedContext("stock-member").firestore();
    config.db = db;
  });

  beforeEach(async () => {
    await env.clearFirestore();
    await env.withSecurityRulesDisabled(async (context) => {
      const admin = context.firestore();
      await setDoc(doc(admin, "adminStores", store.id), {
        ownerUid: "stock-member", memberUids: ["stock-member"],
      });
      await setDoc(doc(admin, "stores", store.id), store);
      // #374 r2: projections demand the store's own slug reservation; addStore
      // always claims before projecting, so the seed mirrors that flow.
      await setDoc(doc(admin, "slugs", store.slug), { storeId: store.id, ownerUid: "stock-member", claimedAt: 0 });
      await setDoc(doc(admin, productPath), product);
    });
  });

  afterAll(async () => { await env?.cleanup(); });

  it("creates a complete public detail after receiving once when the detail was missing", async () => {
    await setDoc(doc(db, purchasePath), {
      storeId: store.id, status: "ready", costingMethod: "latest_purchase",
      tickets: [{ id: "ticket", totalConfirmed: 80 }],
      lines: [{ lineId: "line", ticketId: "ticket", productId: product.id, name: product.name, quantity: 4, unitCost: 20 }],
      subtotal: 80, totalConfirmed: 80,
    });
    const result = await receivePurchaseTx("stock-test");
    const received = { ...product, ...result.stockUpdates.get(product.id) };

    await republishStockSignals(store, [received], [], [product.id]);
    await republishStockSignals(store, [received], [], [product.id]);
    await expect(receivePurchaseTx("stock-test")).rejects.toBeInstanceOf(PurchaseAlreadyReceived);
    expect((await getDoc(doc(db, purchasePath))).data()?.status).toBe("received");
    expect((await getDoc(doc(db, productPath))).data()?.quantityOnHand).toBe(4);

    const publicDb = env.unauthenticatedContext().firestore();
    const detail = (await getDoc(doc(publicDb, detailPath))).data();
    expect(detail).toMatchObject({
      storeId: store.id, productSlug: product.slug, name: product.name, price: 80, stockSignal: "disponible",
    });
    expect(detail).not.toHaveProperty("cost");
    expect(detail).not.toHaveProperty("quantityOnHand");
  });

  it("repairs a missing active versioned detail after receiving stock", async () => {
    const version = "stock-repair-v1";
    const versionedDetailPath = `publicProducts/${store.id}__${product.slug}__${version}`;
    await projectPublicForStore(store, [product], [], { versionId: version });
    await deleteDoc(doc(db, versionedDetailPath));
    await setDoc(doc(db, purchasePath), {
      storeId: store.id, status: "ready", costingMethod: "latest_purchase",
      tickets: [{ id: "ticket", totalConfirmed: 80 }],
      lines: [{ lineId: "line", ticketId: "ticket", productId: product.id, name: product.name, quantity: 4, unitCost: 20 }],
      subtotal: 80, totalConfirmed: 80,
    });
    const result = await receivePurchaseTx("stock-test");
    const received = { ...product, ...result.stockUpdates.get(product.id) };

    await republishStockSignals(store, [received], [], [product.id]);

    const detail = await getDoc(doc(db, versionedDetailPath));
    expect(detail.exists()).toBe(true);
    expect(detail.data()).toMatchObject({ catalogVersion: version, productSlug: product.slug, stockSignal: "disponible" });

    const manifest = await getDoc(doc(db, "publicCatalogs", store.slug));
    expect(manifest.data()).toMatchObject({ version, segmentOf: { [product.slug!]: 0 } });
    expect(manifest.data()).toHaveProperty("segments");
    expect(manifest.data()).not.toHaveProperty("products");
  });

  it("does not activate a staged version when canonical input changes before activation", async () => {
    const options = {
      injectFaults: {
        afterVerify: async () => updateDoc(doc(db, productPath), { updatedAt: "changed-during-publication" }),
      },
    } as any;

    await expect(projectPublicForStore(store, [product], [], options)).rejects.toBeInstanceOf(PublicCatalogConflictError);
    expect((await getDoc(doc(db, "publicCatalogs", store.slug))).exists()).toBe(false);
  });

  it("publica cuando el estado global contiene categorías de otras tiendas", async () => {
    const ownCategory = { id: "own-category", storeId: store.id, name: "Relojes", slug: "relojes", active: true, sortOrder: 1, updatedAt: "2026-12-03" };
    const otherCategory = { id: "other-category", storeId: "other-store", name: "Otra", slug: "otra", active: true, sortOrder: 1, updatedAt: "2026-12-03" };
    await env.withSecurityRulesDisabled(async (context) => {
      await setDoc(doc(context.firestore(), "categories", ownCategory.id), ownCategory);
    });

    await expect(projectPublicForStore(store, [product], [ownCategory, otherCategory] as unknown as Category[]))
      .resolves.toBeUndefined();
    expect((await getDoc(doc(db, "publicCatalogs", store.slug))).get("version")).toBeTruthy();
  });

  it("retains the previous catalog version as a rollback candidate", async () => {
    await projectPublicForStore(store, [product], [], { versionId: "rollback-v1" });
    await updateDoc(doc(db, productPath), { name: "Reloj actualizado", updatedAt: "v2" });
    await projectPublicForStore(store, [product], [], { versionId: "rollback-v2" });

    const oldSegmentId = segmentDocId(store.slug, "rollback-v1", 0);
    expect((await getDoc(doc(db, "publicCatalogSegments", oldSegmentId))).exists()).toBe(true);
    await env.withSecurityRulesDisabled(async (context) => {
      expect((await getDoc(doc(context.firestore(), "publicProducts", `${store.id}__${product.slug}__rollback-v1`))).exists()).toBe(true);
    });
    expect((await getDoc(doc(db, "publicCatalogs", store.slug))).get("version")).toBe("rollback-v2");

    await rollbackPublicCatalog(store.slug);
    expect((await getDoc(doc(db, "publicCatalogs", store.slug))).get("version")).toBe("rollback-v1");
    expect((await getDoc(doc(db, "publicStores", store.slug))).get("catalogVersion")).toBe("rollback-v1");
    const publicDb = env.unauthenticatedContext().firestore();
    expect((await getDoc(doc(publicDb, "publicCatalogSegments", oldSegmentId))).exists()).toBe(true);
  });

  it("uses fresh stock and preserves the existing detail when retrying with stale input", async () => {
    const images = [{ url: "https://example.com/reloj.jpg", isPrimary: true }];
    await setDoc(doc(db, detailPath), { storeId: store.id, price: 95, images, stockSignal: "agotado" });
    await updateDoc(doc(db, productPath), { quantityOnHand: 5 });

    await republishStockSignals(store, [product], [], [product.id]);

    expect((await getDoc(doc(db, detailPath))).data()).toEqual({
      storeId: store.id, price: 95, images, stockSignal: "disponible", availability: "available",
    });
    const catalog = (await getDoc(doc(db, "publicCatalogs", store.slug))).data();
    expect(catalog?.products[0].stockSignal).toBe("disponible");
  });

  it("keeps other public summaries and concurrent pricing edits on stock retry", async () => {
    const unrelated = { productSlug: "otra-pieza", name: "Otra pieza", price: 99, stockSignal: "pocas" };
    await setDoc(doc(db, "publicCatalogs", store.slug), {
      storeId: store.id,
      storeSlug: store.slug,
      categories: [{ id: "keep", name: "Keep" }],
      products: [{ productSlug: product.slug, price: 95, stockSignal: "agotado" }, unrelated],
    });
    await updateDoc(doc(db, productPath), { quantityOnHand: 5 });

    await republishStockSignals(store, [product], [], [product.id]);

    const catalog = (await getDoc(doc(db, "publicCatalogs", store.slug))).data();
    expect(catalog?.categories).toEqual([{ id: "keep", name: "Keep" }]);
    expect(catalog?.products).toEqual([
      { productSlug: product.slug, price: 95, stockSignal: "disponible", availability: "available" },
      unrelated,
    ]);
  });

  it("leaves retired products out when rebuilding a missing catalog", async () => {
    const retired = { ...product, id: "retired", slug: "retired" };
    await setDoc(doc(db, "products", retired.id), { ...retired, status: "draft", isPublic: false });

    await republishStockSignals(store, [product, retired], [], [product.id]);

    const catalog = (await getDoc(doc(db, "publicCatalogs", store.slug))).data();
    expect(catalog?.products.map((entry: { productSlug: string }) => entry.productSlug)).toEqual([product.slug]);
  });

  it("restores a missing summary and preserves unrelated summaries", async () => {
    const unrelated = { productSlug: "otra-pieza", stockSignal: "pocas" };
    const catalogRef = doc(db, "publicCatalogs", store.slug);
    await setDoc(catalogRef, { storeId: store.id, storeSlug: store.slug, products: [unrelated] });

    await republishStockSignals(store, [product], [], [product.id]);

    expect((await getDoc(catalogRef)).data()?.products).toEqual([
      unrelated,
      expect.objectContaining({ productSlug: product.slug, price: 80, stockSignal: "agotado" }),
    ]);
  });

  it.each([{ status: "draft", isPublic: false }, { slug: "reloj-nuevo" }])(
    "never recreates the old public route after %o",
    async (change) => {
      await updateDoc(doc(db, productPath), change);
      await republishStockSignals(store, [product], [], [product.id]);

      expect((await getDoc(doc(db, detailPath))).exists()).toBe(false);
      const catalog = (await getDoc(doc(db, "publicCatalogs", store.slug))).data();
      expect(catalog?.products.some((entry: { productSlug: string }) => entry.productSlug === product.slug)).toBe(false);
    },
  );

  // #353 (PO review, riesgo 1): a stale client saving one product must never
  // regress the public availability another device already published.
  it("keeps a fresh public signal when a stale client saves another product", async () => {
    const chain = { ...product, id: "stock-chain", name: "Cadena", slug: "cadena" };
    await env.withSecurityRulesDisabled(async (context) => {
      const admin = context.firestore();
      // The save persisted the rename to canonical before the public write.
      await setDoc(doc(admin, "products", chain.id), { ...chain, name: "Cadena actualizada" });
      // Another device received 4 watches and published the fresh signal.
      await updateDoc(doc(admin, productPath), { quantityOnHand: 4 });
      await setDoc(doc(admin, "publicCatalogs", store.slug), {
        storeId: store.id,
        storeSlug: store.slug,
        products: [
          { productSlug: product.slug, price: 80, stockSignal: "disponible" },
          { productSlug: chain.slug, price: 70, stockSignal: "agotado" },
        ],
      });
    });
    // This client still remembers stock 0 for the watch (stale) and only edits the chain's name.
    const staleWatch = { ...product, quantityOnHand: 0 };
    const editedChain = { ...chain, name: "Cadena actualizada" };

    await upsertPublicProduct(editedChain, store.slug, [staleWatch, editedChain], [], store);

    const catalog = (await getDoc(doc(db, "publicCatalogs", store.slug))).data();
    const bySlug = new Map<string, Record<string, unknown>>(
      catalog?.products.map((entry: { productSlug: string }) => [entry.productSlug, entry] as const)
    );
    expect(bySlug.get(product.slug!)?.stockSignal).toBe("disponible");
    expect(bySlug.get(product.slug!)?.availability).toBe("available");
    expect(bySlug.get(chain.slug)?.name).toBe("Cadena actualizada");
    expect(bySlug.get(chain.slug)?.stockSignal).toBe("agotado");
  });

  it("projects the saved product's detail from canonical, not from the stale copy", async () => {
    await env.withSecurityRulesDisabled(async (context) => {
      const admin = context.firestore();
      // The save persisted price 120; a concurrent reception added stock afterwards.
      await updateDoc(doc(admin, productPath), { quantityOnHand: 4, prices: { t_retail: 120 } });
      await setDoc(doc(admin, "publicStores", store.slug), { storeId: store.id, slug: store.slug, catalogVersion: "v1" });
      await setDoc(doc(admin, "publicProducts", `${store.id}__${product.slug}__v1`), { storeId: store.id, price: 95, stockSignal: "disponible" });
    });
    const savedButStale = { ...product, prices: { t_retail: 120 }, quantityOnHand: 0 };

    await upsertPublicProduct(savedButStale, store.slug, [savedButStale], [], store);

    expect((await getDoc(doc(db, "publicProducts", `${store.id}__${product.slug}__v1`))).data()).toMatchObject({ price: 120, stockSignal: "disponible" });
  });

  it("removes the active versioned detail when a saved product is unpublished", async () => {
    const versionedPath = `publicProducts/${store.id}__${product.slug}__v1`;
    await env.withSecurityRulesDisabled(async (context) => {
      const admin = context.firestore();
      await setDoc(doc(admin, "publicStores", store.slug), { storeId: store.id, slug: store.slug, catalogVersion: "v1" });
      await setDoc(doc(admin, versionedPath), { storeId: store.id, storeSlug: store.slug, productSlug: product.slug });
      await updateDoc(doc(admin, productPath), { status: "draft", isPublic: false });
    });

    const draft = { ...product, status: "draft" as const, isPublic: false };
    await upsertPublicProduct(draft, store.slug, [draft], [], store);

    expect((await getDoc(doc(db, versionedPath))).exists()).toBe(false);
  });

  it("does update availability for the touched product (manual stock edit)", async () => {
    await env.withSecurityRulesDisabled(async (context) => {
      const admin = context.firestore();
      await updateDoc(doc(admin, productPath), { quantityOnHand: 2 });
      await setDoc(doc(admin, "publicCatalogs", store.slug), {
        storeId: store.id,
        storeSlug: store.slug,
        products: [{ productSlug: product.slug, price: 80, stockSignal: "agotado" }],
      });
    });
    const adjusted = { ...product, quantityOnHand: 2 };

    await upsertPublicProduct(adjusted, store.slug, [adjusted], [], store);

    const catalog = (await getDoc(doc(db, "publicCatalogs", store.slug))).data();
    expect(catalog?.products[0].stockSignal).toBe("disponible");
    expect((await getDoc(doc(db, detailPath))).data()?.stockSignal).toBe("disponible");
  });

  it("keeps other products' availability when a delete rebuilds the catalog", async () => {
    const chain = { ...product, id: "stock-chain", name: "Cadena", slug: "cadena" };
    await env.withSecurityRulesDisabled(async (context) => {
      const admin = context.firestore();
      await setDoc(doc(admin, "products", chain.id), chain);
      await updateDoc(doc(admin, productPath), { quantityOnHand: 4 });
      await setDoc(doc(admin, "publicCatalogs", store.slug), {
        storeId: store.id,
        storeSlug: store.slug,
        products: [
          { productSlug: product.slug, price: 80, stockSignal: "disponible" },
          { productSlug: chain.slug, price: 70, stockSignal: "pocas" },
        ],
      });
    });

    // The delete path rebuilds with the remaining list and no touched products.
    await rebuildPublicCatalog(store.slug, store.id, [{ ...product, quantityOnHand: 0 }], store);

    const catalog = (await getDoc(doc(db, "publicCatalogs", store.slug))).data();
    expect(catalog?.products).toEqual([
      expect.objectContaining({ productSlug: product.slug, stockSignal: "disponible" }),
    ]);
  });

  it("full republish from a stale snapshot keeps fresh availability and prunes retired routes", async () => {
    const retired = { ...product, id: "retired-piece", slug: "retirada" };
    await env.withSecurityRulesDisabled(async (context) => {
      const admin = context.firestore();
      await setDoc(doc(admin, "products", retired.id), { ...retired, status: "draft", isPublic: false });
      // A reception on another device already published fresh availability.
      await updateDoc(doc(admin, productPath), { quantityOnHand: 4 });
      await setDoc(doc(admin, "publicProducts", `${store.id}__retirada`), {
        storeId: store.id, storeSlug: store.slug, productSlug: "retirada", stockSignal: "disponible",
      });
    });
    // Stale memory: stock 0, and it still believes the retired piece is published.
    const staleMemory: Product[] = [
      { ...product, quantityOnHand: 0 },
      { ...retired, status: "published" as const, isPublic: true },
    ];

    await projectPublicForStore(store, staleMemory, []);

    // #547 r2: the publication now serves through the SEGMENTED manifest —
    // fresh availability must live in the active segments, not in a legacy
    // inline array, and the retired route stays pruned.
    const catalog = (await getDoc(doc(db, "publicCatalogs", store.slug))).data();
    expect(Array.isArray(catalog?.segments)).toBe(true);
    const segmentProducts = (
      await Promise.all(
        ((catalog?.segments ?? []) as Array<{ id: string }>).map(async (meta) => {
          const segment = (await getDoc(doc(db, "publicCatalogSegments", meta.id))).data();
          return (segment?.products ?? []) as Array<Record<string, unknown>>;
        })
      )
    ).flat();
    expect(segmentProducts).toEqual([
      expect.objectContaining({ productSlug: product.slug, stockSignal: "disponible" }),
    ]);
    const publicStore = (await getDoc(doc(db, "publicStores", store.slug))).data();
    const versionedDetailPath = `publicProducts/${store.id}__${product.slug}__${publicStore?.catalogVersion}`;
    expect((await getDoc(doc(db, versionedDetailPath))).data()).toMatchObject({ price: 80, stockSignal: "disponible" });
    expect((await getDoc(doc(db, "publicProducts", `${store.id}__retirada`))).exists()).toBe(false);
  });

  // #353 (PO review, riesgo 2): selection of affected products must not depend
  // on the caller's local cache — a stale client still gets its changed
  // products repaired from canonical.
  it("repairs a changed product missing from the caller's stale list", async () => {
    await env.withSecurityRulesDisabled(async (context) => {
      const admin = context.firestore();
      await updateDoc(doc(admin, productPath), { quantityOnHand: 4 });
      await setDoc(doc(admin, "publicCatalogs", store.slug), {
        storeId: store.id,
        storeSlug: store.slug,
        products: [{ productSlug: "otra-pieza", stockSignal: "pocas" }],
      });
    });

    await republishStockSignals(store, [], [], [product.id]);

    expect((await getDoc(doc(db, detailPath))).data()).toMatchObject({ price: 80, stockSignal: "disponible" });
    const catalog = (await getDoc(doc(db, "publicCatalogs", store.slug))).data();
    expect(catalog?.products).toEqual([
      { productSlug: "otra-pieza", stockSignal: "pocas" },
      expect.objectContaining({ productSlug: product.slug, stockSignal: "disponible" }),
    ]);
  });

  it("restores a missing summary at its sortOrder position, not at the end", async () => {
    const early = { ...product, id: "stock-early", name: "Primera pieza", slug: "primera", sortOrder: 0 };
    const late = { ...product, id: "stock-late", name: "Última pieza", slug: "ultima", sortOrder: 90 };
    await env.withSecurityRulesDisabled(async (context) => {
      const admin = context.firestore();
      await setDoc(doc(admin, "products", early.id), early);
      await setDoc(doc(admin, "products", late.id), late);
      await updateDoc(doc(admin, productPath), { quantityOnHand: 4, sortOrder: 50 });
      // The live catalog lost the middle piece's summary (the incident's shape).
      await setDoc(doc(admin, "publicCatalogs", store.slug), {
        storeId: store.id,
        storeSlug: store.slug,
        products: [
          { productSlug: early.slug, sortOrder: 0, stockSignal: "agotado" },
          { productSlug: late.slug, sortOrder: 90, stockSignal: "agotado" },
        ],
      });
    });

    await republishStockSignals(store, [{ ...product, quantityOnHand: 4 }, early, late], [], [product.id]);

    const catalog = (await getDoc(doc(db, "publicCatalogs", store.slug))).data();
    expect(catalog?.products.map((entry: { productSlug: string }) => entry.productSlug)).toEqual([
      early.slug, product.slug, late.slug,
    ]);
  });

  it("never writes this store's public docs for another store's product id", async () => {
    const foreignStore = { ...store, id: "other-store", slug: "other-store" };
    const foreign = { ...product, id: "foreign-piece", storeId: foreignStore.id, slug: "ajena" };
    await env.withSecurityRulesDisabled(async (context) => {
      const admin = context.firestore();
      await setDoc(doc(admin, "adminStores", foreignStore.id), { ownerUid: "other-owner", memberUids: ["other-member"] });
      await setDoc(doc(admin, "stores", foreignStore.id), foreignStore);
      await setDoc(doc(admin, "products", foreign.id), { ...foreign, quantityOnHand: 4 });
    });

    // A member of THIS store cannot read the foreign canonical doc: the call
    // fails loudly instead of silently leaking a public route.
    await expect(republishStockSignals(store, [], [], [foreign.id])).rejects.toThrow();
    expect((await getDoc(doc(db, "publicProducts", `${store.id}__ajena`))).exists()).toBe(false);
    expect((await getDoc(doc(db, "publicCatalogs", store.slug))).exists()).toBe(false);
  });

  it("updates an active segmented catalog in place instead of writing a stale legacy array", async () => {
    const updated = { ...product, name: "Reloj actualizado", prices: { t_retail: 95 }, quantityOnHand: 4 };
    const segmentId = segmentDocId(store.slug, "v1", 0);
    await env.withSecurityRulesDisabled(async (context) => {
      const admin = context.firestore();
      await setDoc(doc(admin, productPath), updated);
      await setDoc(doc(admin, "publicCatalogs", store.slug), {
        storeId: store.id,
        storeSlug: store.slug,
        version: "v1",
        categories: [],
        segments: [{ id: segmentId, index: 0, count: 1, bytes: 120 }],
        segmentOf: { [product.slug!]: 0 },
        fingerprint: "before",
      });
      await setDoc(doc(admin, "publicCatalogSegments", segmentId), {
        index: 0,
        storeId: store.id,
        storeSlug: store.slug,
        version: "v1",
        products: [{ productSlug: product.slug, name: product.name, price: 80, stockSignal: "agotado" }],
      });
    });

    await rebuildPublicCatalog(store.slug, store.id, [updated], store, [updated.id]);

    const manifest = (await getDoc(doc(db, "publicCatalogs", store.slug))).data();
    const segment = (await getDoc(doc(db, "publicCatalogSegments", segmentId))).data();
    expect(manifest?.version).toBe("v1");
    expect(manifest?.products).toBeUndefined();
    expect(manifest?.segments).toHaveLength(1);
    expect(segment?.products[0]).toMatchObject({ productSlug: product.slug, name: "Reloj actualizado", price: 95 });
  });

  it("keeps untouched segments out of an incremental product update", async () => {
    const second = { ...product, id: "untouched-product", name: "Anillo intacto", slug: "anillo-intacto", sortOrder: 2 };
    const updated = { ...product, name: "Reloj actualizado", prices: { t_retail: 95 } };
    const firstSegmentId = segmentDocId(store.slug, "v1", 0);
    const secondSegmentId = segmentDocId(store.slug, "v1", 1);
    await env.withSecurityRulesDisabled(async (context) => {
      const admin = context.firestore();
      await setDoc(doc(admin, productPath), updated);
      await setDoc(doc(admin, "products", second.id), second);
      await setDoc(doc(admin, "publicCatalogs", store.slug), {
        storeId: store.id, storeSlug: store.slug, version: "v1", categories: [],
        segments: [
          { id: firstSegmentId, index: 0, count: 1, bytes: 120 },
          { id: secondSegmentId, index: 1, count: 1, bytes: 120 },
        ],
        segmentOf: { [product.slug!]: 0, [second.slug!]: 1 }, fingerprint: "before",
      });
      await setDoc(doc(admin, "publicCatalogSegments", firstSegmentId), {
        index: 0, storeId: store.id, storeSlug: store.slug, version: "v1",
        products: [{ productSlug: product.slug, name: product.name, price: 80, sortOrder: 1 }],
      });
      await setDoc(doc(admin, "publicCatalogSegments", secondSegmentId), {
        index: 1, storeId: store.id, storeSlug: store.slug, version: "v1",
        products: [{ productSlug: second.slug, name: second.name, price: 120, sortOrder: 2 }], untouched: "preserve",
      });
    });
    const before = (await getDoc(doc(db, "publicCatalogSegments", secondSegmentId))).data();
    expect(before?.untouched).toBe("preserve");

    await rebuildPublicCatalog(store.slug, store.id, [updated, second], store, [updated.id]);

    const untouched = (await getDoc(doc(db, "publicCatalogSegments", secondSegmentId))).data();
    expect(untouched?.untouched).toBe("preserve");
    expect(untouched?.products[0]).toMatchObject({ productSlug: second.slug, name: second.name });
    const manifest = (await getDoc(doc(db, "publicCatalogs", store.slug))).data();
    expect(manifest?.segmentOf).toEqual({ [product.slug!]: 0, [second.slug!]: 1 });
  });

  it("preserves per-color signals of untouched products when rebuilding after a delete", async () => {
    const design = {
      ...product, id: "stock-design", name: "Diseño con colores", slug: "diseno",
      variants: [
        { id: "color-g", color: "Gold", quantityOnHand: 3, createdAt: "", updatedAt: "" },
        { id: "color-s", color: "Silver", quantityOnHand: 0, createdAt: "", updatedAt: "" },
      ],
    };
    await env.withSecurityRulesDisabled(async (context) => {
      const admin = context.firestore();
      await setDoc(doc(admin, "products", design.id), design);
      await setDoc(doc(admin, "publicCatalogs", store.slug), {
        storeId: store.id,
        storeSlug: store.slug,
        products: [{
          productSlug: design.slug,
          stockSignal: "disponible",
          variants: [
            { id: "color-g", color: "Gold", stockSignal: "disponible" },
            { id: "color-s", color: "Silver", stockSignal: "agotado" },
          ],
        }],
      });
    });
    // The deleting client's memory still believes the silver shelf has stock.
    const staleDesign = {
      ...design,
      variants: design.variants.map((variant) => ({ ...variant, quantityOnHand: 2 })),
    };

    await rebuildPublicCatalog(store.slug, store.id, [staleDesign], store);

    const catalog = (await getDoc(doc(db, "publicCatalogs", store.slug))).data();
    expect(catalog?.products[0]).toMatchObject({
      productSlug: design.slug,
      stockSignal: "disponible",
      variants: [
        { id: "color-g", stockSignal: "disponible" },
        { id: "color-s", stockSignal: "agotado" },
      ],
    });
  });

  // #353 (PO review, riesgo 3): Fer's real case — several arracadas with equal
  // sizes and different codes created from Compras, plus a color line.
  // Reception must keep every ficha's identity, cost and stock separate.
  it("keeps identity, cost and stock separate for similar products and color lines", async () => {
    const arrSmall1 = { ...product, id: "arr-1", name: "Arracada Silver Small", slug: "arracada-silver-small", sku: "ACE22-1", prices: { t_retail: 80 } };
    const arrSmall2 = { ...product, id: "arr-2", name: "Arracada Silver Small", slug: "arracada-silver-small-2", sku: "ACE22-2", prices: { t_retail: 85 } };
    const arrBig = { ...product, id: "arr-3", name: "Arracada Silver", slug: "arracada-silver", sku: "AAR0081", prices: { t_retail: 95 } };
    const austin = {
      ...product, id: "austin", name: "Reloj Austin", slug: "reloj-austin", sku: "OLIV-RELOJ-AUSTIN",
      variants: [
        { id: "austin-g", color: "Gold", quantityOnHand: 0, createdAt: "" },
        { id: "austin-s", color: "Silver", quantityOnHand: 0, createdAt: "" },
      ],
    };
    const lines = [
      { lineId: "l1", ticketId: "ticket", productId: arrSmall1.id, name: "Arracada Silver Small", quantity: 2, unitCost: 25 },
      { lineId: "l2", ticketId: "ticket", productId: arrSmall2.id, name: "Arracada Silver Small", quantity: 3, unitCost: 30 },
      { lineId: "l3", ticketId: "ticket", productId: arrBig.id, name: "Arracada Silver", quantity: 1, unitCost: 40 },
      { lineId: "l4", ticketId: "ticket", productId: austin.id, variantId: "austin-g", name: "Reloj Austin Gold", quantity: 4, unitCost: 100 },
    ];
    await env.withSecurityRulesDisabled(async (context) => {
      const admin = context.firestore();
      await setDoc(doc(admin, "products", arrSmall1.id), arrSmall1);
      await setDoc(doc(admin, "products", arrSmall2.id), arrSmall2);
      await setDoc(doc(admin, "products", arrBig.id), arrBig);
      await setDoc(doc(admin, "products", austin.id), austin);
    });
    await setDoc(doc(db, purchasePath), {
      storeId: store.id, status: "ready", costingMethod: "latest_purchase",
      tickets: [{ id: "ticket", totalConfirmed: 580 }],
      lines,
      subtotal: 580, totalConfirmed: 580,
    });

    await receivePurchaseTx("stock-test");

    const canonical = async (id: string) => (await getDoc(doc(db, "products", id))).data();
    expect((await canonical(arrSmall1.id))?.quantityOnHand).toBe(2);
    expect((await canonical(arrSmall2.id))?.quantityOnHand).toBe(3);
    expect((await canonical(arrBig.id))?.quantityOnHand).toBe(1);
    const austinAfter = await canonical(austin.id);
    const shelf = (variantId: string) =>
      austinAfter?.variants.find((variant: { id: string }) => variant.id === variantId);
    expect(shelf("austin-g")?.quantityOnHand).toBe(4);
    expect(shelf("austin-s")?.quantityOnHand).toBe(0);
    // A color design keeps no product-level shelf of its own.
    expect(austinAfter?.quantityOnHand).toBe(0);

    // The purchase keeps each line's captured identity and cost untouched.
    const purchase = (await getDoc(doc(db, purchasePath))).data();
    expect(purchase?.status).toBe("received");
    expect(purchase?.lines).toEqual(lines);

    // Each ficha keeps its own public route and price; the design keeps one
    // route with per-color signals.
    await republishStockSignals(
      store,
      [
        { ...arrSmall1, quantityOnHand: 2 },
        { ...arrSmall2, quantityOnHand: 3 },
        { ...arrBig, quantityOnHand: 1 },
        { ...austin, variants: austinAfter?.variants },
      ],
      [],
      [arrSmall1.id, arrSmall2.id, arrBig.id, austin.id]
    );
    const detail = async (slug: string) =>
      (await getDoc(doc(db, "publicProducts", `${store.id}__${slug}`))).data();
    expect(await detail("arracada-silver-small")).toMatchObject({ price: 80, stockSignal: "disponible" });
    expect(await detail("arracada-silver-small-2")).toMatchObject({ price: 85, stockSignal: "disponible" });
    expect(await detail("arracada-silver")).toMatchObject({ price: 95, stockSignal: "disponible" });
    expect(await detail("reloj-austin")).toMatchObject({
      variants: [
        expect.objectContaining({ id: "austin-g", stockSignal: "disponible" }),
        expect.objectContaining({ id: "austin-s", stockSignal: "agotado" }),
      ],
    });
    const catalog = (await getDoc(doc(db, "publicCatalogs", store.slug))).data();
    expect(catalog?.products.map((entry: { productSlug: string }) => entry.productSlug).sort()).toEqual([
      "arracada-silver",
      "arracada-silver-small",
      "arracada-silver-small-2",
      "reloj-austin",
    ]);
  });

  // #353 (UX review, hallazgo mayor): restocking a piece manually marked
  // «Agotado» must refresh that manual mark too — the public page reads
  // availability OR stockSignal, and a stale sold_out kept showing «Agotado»
  // in silence after a reception.
  it("clears a stale manual sold_out when the reception restocks the piece", async () => {
    await env.withSecurityRulesDisabled(async (context) => {
      const admin = context.firestore();
      await updateDoc(doc(admin, productPath), { availability: "sold_out" });
      await setDoc(doc(admin, detailPath), { storeId: store.id, price: 80, availability: "sold_out", stockSignal: "agotado" });
      await setDoc(doc(admin, "publicCatalogs", store.slug), {
        storeId: store.id,
        storeSlug: store.slug,
        products: [{ productSlug: product.slug, price: 80, availability: "sold_out", stockSignal: "agotado" }],
      });
    });
    await setDoc(doc(db, purchasePath), {
      storeId: store.id, status: "ready", costingMethod: "latest_purchase",
      tickets: [{ id: "ticket", totalConfirmed: 60 }],
      lines: [{ lineId: "line", ticketId: "ticket", productId: product.id, name: product.name, quantity: 3, unitCost: 20 }],
      subtotal: 60, totalConfirmed: 60,
    });

    await receivePurchaseTx("stock-test");
    await republishStockSignals(store, [{ ...product, quantityOnHand: 3 }], [], [product.id]);

    expect((await getDoc(doc(db, productPath))).data()?.availability).toBe("available");
    const detail = (await getDoc(doc(db, detailPath))).data();
    expect(detail).toMatchObject({ availability: "available", stockSignal: "disponible" });
    const catalog = (await getDoc(doc(db, "publicCatalogs", store.slug))).data();
    expect(catalog?.products[0]).toMatchObject({ availability: "available", stockSignal: "disponible" });
  });

  it("clears a stale manual sold_out when a color line restocks the design", async () => {
    const design = {
      ...product, id: "sold-design", name: "Diseño agotado", slug: "diseno-agotado",
      availability: "sold_out" as const,
      variants: [{ id: "d-g", color: "Gold", quantityOnHand: 0, createdAt: "", updatedAt: "" }],
    };
    await env.withSecurityRulesDisabled(async (context) => {
      const admin = context.firestore();
      await setDoc(doc(admin, "products", design.id), design);
    });
    await setDoc(doc(db, "purchases", "sold-design-purchase"), {
      storeId: store.id, status: "ready", costingMethod: "latest_purchase",
      tickets: [{ id: "ticket", totalConfirmed: 100 }],
      lines: [{ lineId: "line", ticketId: "ticket", productId: design.id, variantId: "d-g", name: "Diseño agotado Gold", quantity: 2, unitCost: 50 }],
      subtotal: 100, totalConfirmed: 100,
    });

    await receivePurchaseTx("sold-design-purchase");

    const canonical = (await getDoc(doc(db, "products", design.id))).data();
    expect(canonical?.availability).toBe("available");
    expect(canonical?.variants[0].quantityOnHand).toBe(2);
  });

  it("#372 clears a stale manual sold_out when the restocked design had UNTRACKED colors", async () => {
    // Colors created without a captured shelf: totalStock is NULL (not 0) —
    // the same "no pieces" for the clearing decision.
    const design = {
      ...product, id: "untracked-design", name: "Diseño sin rastrear", slug: "diseno-sin-rastrear",
      availability: "sold_out" as const,
      variants: [{ id: "u-g", color: "Gold", createdAt: "", updatedAt: "" }],
    };
    await env.withSecurityRulesDisabled(async (context) => {
      const admin = context.firestore();
      await setDoc(doc(admin, "products", design.id), design);
    });
    await setDoc(doc(db, "purchases", "untracked-design-purchase"), {
      storeId: store.id, status: "ready", costingMethod: "latest_purchase",
      tickets: [{ id: "ticket", totalConfirmed: 100 }],
      lines: [{ lineId: "line", ticketId: "ticket", productId: design.id, variantId: "u-g", name: "Diseño sin rastrear Gold", quantity: 2, unitCost: 50 }],
      subtotal: 100, totalConfirmed: 100,
    });

    await receivePurchaseTx("untracked-design-purchase");

    const canonical = (await getDoc(doc(db, "products", design.id))).data();
    expect(canonical?.availability).toBe("available");
    expect(canonical?.variants[0].quantityOnHand).toBe(2);

    // Review follow-up: the PUBLIC side follows (detail + catalog) after the
    // post-reception republish, same as the product-level case.
    await republishStockSignals(store, [{ ...design, availability: "available" as const, variants: canonical!.variants }], [], [design.id]);
    const detail = (await getDoc(doc(db, "publicProducts", `${store.id}__${design.slug}`))).data();
    expect(detail).toMatchObject({ availability: "available", stockSignal: "disponible" });
    const catalog = (await getDoc(doc(db, "publicCatalogs", store.slug))).data();
    expect(catalog?.products.find((entry: { productSlug?: string }) => entry.productSlug === design.slug))
      .toMatchObject({ availability: "available", stockSignal: "disponible" });
  });

  it("retains private legacy fields but publishes inventory availability from actual stock (#489)", async () => {
    // Legacy private fields are not a migration target. Public inventory
    // availability follows canonical quantities under the PO's #489 rule.
    const paused = { ...product, id: "paused-piece", name: "Pieza pausada", slug: "pausada", availability: "sold_out" as const, quantityOnHand: 5 };
    const low = { ...product, id: "low-piece", name: "Pieza pocas", slug: "pocas", availability: "low_stock" as const, quantityOnHand: 1 };
    await env.withSecurityRulesDisabled(async (context) => {
      const admin = context.firestore();
      await setDoc(doc(admin, "products", paused.id), paused);
      await setDoc(doc(admin, "products", low.id), low);
    });
    await setDoc(doc(db, "purchases", "marks-purchase"), {
      storeId: store.id, status: "ready", costingMethod: "latest_purchase",
      tickets: [{ id: "ticket", totalConfirmed: 70 }],
      lines: [
        { lineId: "l1", ticketId: "ticket", productId: paused.id, name: paused.name, quantity: 3, unitCost: 10 },
        { lineId: "l2", ticketId: "ticket", productId: low.id, name: low.name, quantity: 4, unitCost: 10 },
      ],
      subtotal: 70, totalConfirmed: 70,
    });

    await receivePurchaseTx("marks-purchase");

    expect((await getDoc(doc(db, "products", paused.id))).data()).toMatchObject({
      availability: "sold_out", quantityOnHand: 8,
    });
    expect((await getDoc(doc(db, "products", low.id))).data()).toMatchObject({
      availability: "low_stock", quantityOnHand: 5,
    });
    await republishStockSignals(store, [paused, low], [], [paused.id, low.id]);
    for (const p of [paused, low]) {
      expect((await getDoc(doc(db, "publicProducts", `${store.id}__${p.slug}`))).data())
        .toMatchObject({ availability: "available", stockSignal: "disponible" });
    }
    // Publication never repairs administrative quantities or erases legacy fields.
    expect((await getDoc(doc(db, "products", paused.id))).data()).toMatchObject({ availability: "sold_out", quantityOnHand: 8 });
  });
});

describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)("#489 legacy summaries without stock signals", () => {
  it("preserves the conservative legacy state instead of using an unrelated stale product snapshot", async () => {
    const testEnv = await initializeTestEnvironment({ projectId: FIREBASE_DEV_PROJECT_ID, firestore: { rules: readFileSync("firestore.rules", "utf8") } });
    try {
      config.db = testEnv.authenticatedContext("stock-member").firestore();
      const chain = { ...product, id: "stock-legacy-chain", slug: "legacy-chain" };
      await testEnv.withSecurityRulesDisabled(async (context) => {
        const admin = context.firestore();
        await setDoc(doc(admin, "adminStores", store.id), { ownerUid: "stock-member", memberUids: ["stock-member"] });
        await setDoc(doc(admin, "stores", store.id), store);
        await setDoc(doc(admin, "products", product.id), { ...product, availability: "sold_out" });
        await setDoc(doc(admin, "products", chain.id), chain);
        await setDoc(doc(admin, "publicCatalogs", store.slug), { storeId: store.id, storeSlug: store.slug, products: [{ productSlug: product.slug, availability: "sold_out" }] });
      });
      await upsertPublicProduct(chain, store.slug, [{ ...product, quantityOnHand: 5 }, chain], [], store);
      const result = (await getDoc(doc(config.db!, "publicCatalogs", store.slug))).data()?.products.find((p: { productSlug: string }) => p.productSlug === product.slug);
      expect(result.availability).toBe("sold_out");
      expect(result.stockSignal).toBeUndefined();
    } finally { await testEnv.cleanup(); }
  });
});
