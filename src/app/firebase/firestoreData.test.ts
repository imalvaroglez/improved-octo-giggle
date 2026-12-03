import { describe, it, expect } from "vitest";
import {
  projectPublicProductSummary,
  projectPublicProductDetail,
  projectPublicStore,
  projectAdminStore,
  publicProductId,
  isPublished,
  SlugTakenError,
  stripUndefined,
  applyRelativeDeltas,
} from "./firestoreData";
import {
  PUBLIC_STORE_FIELDS,
  PUBLIC_PRODUCT_FIELDS,
  ADMIN_STORE_FIELDS,
  ADMIN_STORE_EXCLUSIONS,
} from "./rules-allowlist";
import type { Product, Store, Category } from "../../types";

// Unit tests for the public-projection builders. These guarantee that the docs
// anonymous visitors read physically carry NO private fields — the security
// model is "leak-proof by construction", and these tests lock that invariant.
// (The Firestore read path is covered by e2e/public-catalog.spec.ts.)

function baseProduct(overrides: Partial<Product> = {}): Product {
  return {
    id: "p1",
    storeId: "s1",
    name: "Perfume",
    category: "perfume",
    isPublic: true,
    slug: "perfume",
    ...overrides,
  } as Product;
}

const store: Store = {
  id: "s1",
  name: "Santi",
  slug: "santi",
  type: "on_demand",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  ownerUid: "uid-secret",
  memberUids: ["uid-secret"],
};

const category: Category = {
  id: "s1__perfume",
  storeId: "s1",
  name: "Perfumes",
  slug: "perfume",
  sortOrder: 0,
  active: true,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

describe("projectPublicStore", () => {
  it("exposes identity + storefront, never membership fields", () => {
    const projected = projectPublicStore(store);
    expect(projected.name).toBe("Santi");
    expect(projected.slug).toBe("santi");
    expect(projected.type).toBe("on_demand");
    // Membership fields must be physically absent.
    expect("ownerUid" in projected).toBe(false);
    expect("memberUids" in projected).toBe(false);
    expect("pendingInvites" in projected).toBe(false);
  });
});

describe("projectPublicProductSummary", () => {
  it("on-demand: copies price, omits cost/notes/inventory", () => {
    const projected = projectPublicProductSummary(
      baseProduct({ price: 1500, cost: 900, privateNotes: "secreto", quantityOnHand: 5 }),
      "santi"
    );
    expect(projected.price).toBe(1500);
    expect("cost" in projected).toBe(false);
    expect("privateNotes" in projected).toBe(false);
    expect("quantityOnHand" in projected).toBe(false);
    expect(projected.storeSlug).toBe("santi");
    expect(projected.productSlug).toBe("perfume");
  });

  it("inventory-tiered: resolved default price PLUS the public tier map (owner decision 2026-08-29); cost stays private", () => {
    const tieredStore = {
      defaultTierId: "t_wholesale",
      priceTiers: [
        { id: "t_retail", label: "Menudeo", order: 0 },
        { id: "t_wholesale", label: "Mayoreo", order: 1 },
        { id: "t_reseller", label: "Emprendedora", order: 2, hidden: true },
      ],
    } as unknown as Store;
    const projected = projectPublicProductSummary(
      baseProduct({
        prices: { t_retail: 2000, t_wholesale: 1500, t_reseller: 1700 },
        cost: 800,
      }),
      "joyeria",
      tieredStore
    );
    expect(projected.price).toBe(1500);
    // Public tier prices — hidden tiers excluded, cost never appears.
    expect(projected.prices).toEqual({ t_retail: 2000, t_wholesale: 1500 });
    expect("cost" in projected).toBe(false);
    // Without a tier map in the projection (stale doc) only the single price exists.
    const legacy = projectPublicProductSummary(
      baseProduct({ prices: { retail: 2000, wholesale: 1500 } }),
      "joyeria"
    );
    expect(legacy.price).toBe(2000);
    expect("prices" in legacy).toBe(false);
    // A store WITHOUT its own priceTiers must not carry a prices map either,
    // even when the product has t_* keys (review F3: no canonical fallback).
    const noTiersStore = { defaultTierId: "t_retail" } as unknown as Store;
    const noTiers = projectPublicProductSummary(
      baseProduct({ prices: { t_retail: 2000 } }),
      "joyeria",
      noTiersStore
    );
    expect(noTiers.price).toBe(2000);
    expect("prices" in noTiers).toBe(false);
  });

  it("includes the public finish in the catalog summary, never internal costs", () => {
    const projected = projectPublicProductSummary(
      baseProduct({ finish: "Dorado", cost: 300, privateNotes: "secreto" }),
      "olivia"
    );
    expect(projected.finish).toBe("Dorado");
    expect("cost" in projected).toBe(false);
    expect("privateNotes" in projected).toBe(false);
  });

  it("picks the primary gallery image for the grid", () => {
    const projected = projectPublicProductSummary(
      baseProduct({
        images: [
          { id: "a", url: "http://x/2", storagePath: "p", order: 1, isPrimary: false },
          { id: "b", url: "http://x/1", storagePath: "p", order: 0, isPrimary: true },
        ],
      }),
      "santi"
    );
    expect(projected.imageUrl).toBe("http://x/1");
  });
});

describe("projectPublicProductDetail", () => {
  it("exposes gallery + material + categories, never cost/inventory/notes", () => {
    const projected = projectPublicProductDetail(
      baseProduct({
        publicDescription: "descripcion",
        material: "plata 925",
        finish: "dorado",
        dimensions: "50 cm",
        care: "evita agua",
        cost: 400,
        privateNotes: "secreto",
        quantityOnHand: 9,
        lowStockAt: 2,
        images: [{ id: "a", url: "http://x/1", storagePath: "p", alt: "foto", order: 0, isPrimary: true }],
        categoryIds: ["s1__perfume"],
      }),
      "santi",
      [category]
    );
    expect(projected.material).toBe("plata 925");
    expect((projected.images as unknown[]).length).toBe(1);
    const cats = projected.categories as { id: string; name: string; slug: string }[];
    expect(cats[0]).toEqual({ id: "s1__perfume", name: "Perfumes", slug: "perfume" });
    // Private fields must be absent.
    expect("cost" in projected).toBe(false);
    expect("privateNotes" in projected).toBe(false);
    expect("quantityOnHand" in projected).toBe(false);
    expect("lowStockAt" in projected).toBe(false);
  });

  it("tiered: prices per visible tier + stock signal (owner decision 2026-08-29)", () => {
    const tieredStore = {
      defaultTierId: "t_girly",
      priceTiers: [
        { id: "t_retail", label: "Menudeo", order: 0 },
        { id: "t_girly", label: "Girly", order: 1 },
      ],
    } as unknown as Store;
    const projected = projectPublicProductDetail(
      baseProduct({ prices: { t_retail: 140, t_girly: 115, t_oculto: 90 }, cost: 60 }),
      "olivia",
      [],
      tieredStore
    );
    expect(projected.price).toBe(115);
    expect(projected.prices).toEqual({ t_retail: 140, t_girly: 115 });
    expect("cost" in projected).toBe(false);
  });
});

describe("projectPublicStore — niveles públicos (carrito)", () => {
  const tieredStore: Store = {
    ...store,
    type: "inventory_tiered",
    priceTiers: [
      { id: "t_retail", label: "Menudeo", order: 0 },
      { id: "t_girly", label: "Girly", order: 1, minPieces: 5 },
      { id: "t_iconic", label: "Iconic", order: 2, minAmount: 1000 },
      { id: "t_secreto", label: "Oculto", order: 3, hidden: true },
    ],
    defaultTierId: "t_girly",
  };

  it("expone los tiers visibles con sus mínimos y el default resuelto", () => {
    const projected = projectPublicStore(tieredStore);
    expect(projected.priceTiers).toEqual([
      { id: "t_retail", label: "Menudeo", order: 0 },
      { id: "t_girly", label: "Girly", order: 1, minPieces: 5 },
      { id: "t_iconic", label: "Iconic", order: 2, minAmount: 1000 },
    ]);
    expect(projected.defaultTierId).toBe("t_girly");
  });

  it("sin priceTiers propias (legacy/estancado) emite null; la UI cae al precio único", () => {
    const projected = projectPublicStore(store);
    expect(projected.priceTiers).toBeNull();
    expect(projected.defaultTierId).toBeNull();
  });
});

describe("stockSignal — señal gruesa de inventario (nunca cifras)", () => {
  it("0 → agotado, <= lowStockAt → pocas, resto → disponible", () => {
    expect(projectPublicProductSummary(baseProduct({ quantityOnHand: 0, lowStockAt: 2 }), "santi").stockSignal).toBe("agotado");
    expect(projectPublicProductSummary(baseProduct({ quantityOnHand: 1, lowStockAt: 2 }), "santi").stockSignal).toBe("pocas");
    expect(projectPublicProductSummary(baseProduct({ quantityOnHand: 9, lowStockAt: 2 }), "santi").stockSignal).toBe("disponible");
  });

  it("negativo → agotado; sin inventario (on_demand) → disponible", () => {
    expect(projectPublicProductSummary(baseProduct({ quantityOnHand: -2 }), "santi").stockSignal).toBe("agotado");
    expect(projectPublicProductSummary(baseProduct({}), "santi").stockSignal).toBe("disponible");
  });

  it("la señal vive también en el detalle y jamás incluye la cifra", () => {
    const projected = projectPublicProductDetail(
      baseProduct({ quantityOnHand: 1, lowStockAt: 3 }),
      "santi",
      []
    );
    expect(projected.stockSignal).toBe("pocas");
    expect(JSON.stringify(projected)).not.toContain("quantityOnHand");
  });
});

it("#461 publica precios visibles por color y nunca costos ni niveles ocultos", () => {
  const projected = projectPublicProductSummary(
    baseProduct({
      prices: { t_retail: 300, t_private: 1 },
      variants: [
        { id: "gold", color: "Dorado", cost: 100, prices: { t_retail: 350, t_private: 2 }, createdAt: "", updatedAt: "" },
        { id: "silver", color: "Plateado", cost: 200, prices: { t_retail: 325, t_private: 3 }, createdAt: "", updatedAt: "" },
      ],
    }),
    "santi",
    { ...store, priceTiers: [{ id: "t_retail", label: "Regular", order: 1 }], defaultTierId: "t_retail" }
  );
  expect(projected.variants).toMatchObject([
    { id: "gold", prices: { t_retail: 350 } },
    { id: "silver", prices: { t_retail: 325 } },
  ]);
  expect(JSON.stringify(projected)).not.toContain("t_private");
  expect(JSON.stringify(projected)).not.toContain('"cost"');
});

describe("publicProductId", () => {
  it("composes storeId + product slug", () => {
    expect(publicProductId("s1", "collar-de-oro")).toBe("s1__collar-de-oro");
  });
});

// A product without a slug has no addressable public doc — projecting it would
// write summaries with productSlug: null (ProductMiniForm publishes slugless
// products), i.e. a dead card linking /producto/null.
describe("isPublished", () => {
  it("con slug → true", () => {
    expect(isPublished(baseProduct())).toBe(true);
  });

  it("sin slug → false (no hay doc público direccionable)", () => {
    expect(isPublished(baseProduct({ slug: null } as unknown as Partial<Product>))).toBe(false);
  });

  it('status "draft" → false aunque tenga slug e isPublic', () => {
    expect(isPublished(baseProduct({ status: "draft" }))).toBe(false);
  });
});

describe("SlugTakenError", () => {
  it("carries the colliding slug and a Spanish message", () => {
    const err = new SlugTakenError("santi");
    expect(err.slug).toBe("santi");
    expect(err.message).toContain("santi");
  });
});

// G-P03 inverse test: a safe projection enumerates fields and MUST ignore unknown
// source keys. Adding a private field to the source cannot change the output. This
// would fail if a projector ever did `{ ...source }` or copied a forbidden field.
describe("public projection allow-list (G-P03)", () => {
  const STORE_ALLOWED = PUBLIC_STORE_FIELDS as readonly string[];
  const PRODUCT_ALLOWED = PUBLIC_PRODUCT_FIELDS as readonly string[];

  it("projectPublicStore emits only allow-listed keys", () => {
    // Source carries private/control fields a projection must never copy.
    const source = {
      id: "s1",
      name: "Olivia",
      slug: "olivia",
      type: "inventory_tiered",
      whatsappPhone: "+52",
      storefront: null,
      ownerUid: "u1",
      memberUids: ["u1"],
      pendingInvites: ["x@y.z"],
      skuPrefix: "OL",
      createdAt: "t0",
      updatedAt: "t1",
    } as unknown as Store;
    const out = projectPublicStore(source) as Record<string, unknown>;
    const keys = Object.keys(out);
    // (a) No forbidden key leaks.
    for (const f of ["ownerUid", "memberUids", "pendingInvites", "skuPrefix"] as const) {
      expect(keys, `leaked ${f}`).not.toContain(f);
    }
    // (b) Every emitted key is allow-listed.
    for (const k of keys) expect(STORE_ALLOWED, `unexpected key ${k}`).toContain(k);
  });

  it("projectPublicProductDetail strips cost/inventory/notes and wholesale/reseller prices", () => {
    const source = {
      id: "p1",
      storeId: "s1",
      name: "Collar",
      slug: "collar",
      sku: "COL-1",
      publicDescription: "descripcion",
      material: "plata",
      finish: "pulido",
      dimensions: "40cm",
      care: "evita agua",
      images: [],
      categoryIds: [],
      availability: "available",
      canInquire: false,
      isFeatured: false,
      isNew: false,
      // Private fields that must never appear in a public doc.
      cost: 800,
      privateNotes: "secreto",
      quantityOnHand: 12,
      lowStockAt: 3,
      // Full tiered pricing — only retail may survive.
      prices: { retail: 2000, wholesale: 1500, reseller: 1700 },
    } as unknown as Product;
    const out = projectPublicProductDetail(source, "olivia", []) as Record<string, unknown>;
    const keys = Object.keys(out);
    // (a) No private key leaks.
    for (const f of ["cost", "privateNotes", "quantityOnHand", "lowStockAt"] as const) {
      expect(keys, `leaked ${f}`).not.toContain(f);
    }
    // (b) prices, when present, is { retail } only.
    if (keys.includes("prices")) {
      const prices = out.prices as Record<string, unknown>;
      expect(prices).toEqual({ retail: 2000 });
      expect("wholesale" in prices).toBe(false);
      expect("reseller" in prices).toBe(false);
    }
    // (c) Every emitted key is allow-listed.
    for (const k of keys) expect(PRODUCT_ALLOWED, `unexpected key ${k}`).toContain(k);
  });

  it("adding a private field to the source does not change the public output", () => {
    const base = {
      id: "s1",
      name: "Olivia",
      slug: "olivia",
      type: "inventory_tiered",
      whatsappPhone: null,
      storefront: null,
    } as unknown as Store;
    // An unknown/private field on the source MUST be ignored — a safe projection
    // never spreads the source. This assertion fails the moment a projector does.
    expect(projectPublicStore({ ...base, secretNewField: "leak" } as unknown as Store)).toEqual(
      projectPublicStore(base)
    );
  });
});

// G-P02 control-plane projection: adminStores/{id} carries ONLY allow-listed
// control metadata, never business content or tenant PII. super_admin lists this
// collection for platform administration, so it must be leak-proof by
// construction (mirrors the public-projection inverse test above).
describe("projectAdminStore control-plane projection (G-P02)", () => {
  const ALLOWED = ADMIN_STORE_FIELDS as readonly string[];
  const EXCLUSIONS = ADMIN_STORE_EXCLUSIONS as readonly string[];

  it("emits only allow-listed control keys, never business content/PII", () => {
    const source = {
      id: "s1",
      name: "Olivia",
      slug: "olivia",
      type: "inventory_tiered",
      // Business content + client PII that must NEVER reach adminStores.
      whatsappPhone: "+5255",
      skuPrefix: "OL",
      storefront: { hero: { title: "x" } },
      // Control fields that DO belong on adminStores.
      ownerUid: "u1",
      memberUids: ["u1", "u2"],
      pendingInvites: ["x@y.z"],
      createdAt: "t0",
      updatedAt: "t1",
      retainedPrivacyRequestCount: 2,
    } as unknown as { id: string } & Record<string, unknown>;
    const out = projectAdminStore(source) as Record<string, unknown>;
    const keys = Object.keys(out);
    // (a) No excluded business/PII key leaks.
    for (const f of EXCLUSIONS) expect(keys, `leaked ${f}`).not.toContain(f);
    // (b) Every emitted key is control-allow-listed.
    for (const k of keys) expect(ALLOWED, `unexpected key ${k}`).toContain(k);
    // (c) storeId echoes the source id.
    expect(out.storeId).toBe("s1");
    expect(out.ownerUid).toBe("u1");
    expect(out.memberUids).toEqual(["u1", "u2"]);
  });

  it("defaults retainedPrivacyRequestCount to 0 and pendingInvites to []", () => {
    const out = projectAdminStore({
      id: "s1",
      name: "Olivia",
      slug: "olivia",
      type: "on_demand",
      ownerUid: "u1",
      memberUids: ["u1"],
      createdAt: "t0",
      updatedAt: "t1",
    }) as Record<string, unknown>;
    expect(out.retainedPrivacyRequestCount).toBe(0);
    expect(out.pendingInvites).toEqual([]);
  });

  it("partial patch input emits only present keys — never resets defaults", () => {
    // updateStore persists patches (anti last-writer-wins): the control-plane
    // projection must not re-seed pendingInvites/retainedPrivacyRequestCount
    // from a patch that doesn't carry them.
    const out = projectAdminStore({ id: "s1", name: "Olivia", updatedAt: "t2" }) as Record<string, unknown>;
    expect(out).toEqual({ storeId: "s1", name: "Olivia", updatedAt: "t2" });
  });

  it("membership-carrying patch still seeds the control defaults", () => {
    const out = projectAdminStore({ id: "s1", memberUids: ["u1"], updatedAt: "t" }) as Record<string, unknown>;
    expect(out.pendingInvites).toEqual([]);
    expect(out.retainedPrivacyRequestCount).toBe(0);
  });

  it("adding a private field to the source does not change the control output", () => {
    const base = {
      id: "s1",
      name: "Olivia",
      slug: "olivia",
      type: "on_demand",
      ownerUid: "u1",
      memberUids: ["u1"],
      createdAt: "t0",
      updatedAt: "t1",
    } as unknown as { id: string } & Record<string, unknown>;
    // A safe projection never spreads the source — unknown keys cannot land here.
    expect(projectAdminStore({ ...base, secretNewField: "leak" })).toEqual(projectAdminStore(base));
  });
});

// Regression for the F3 purchase-persist bug: a purchase line carrying
// `price: undefined` (inventory_tiered) nested inside `lines[]` reached
// Firestore as a literal undefined and was rejected ("Unsupported field value").
// saveEntity must strip undefined RECURSIVELY (not just top-level).
describe("saveEntity stripUndefined (recursive)", () => {
  it("removes undefined at the top level", () => {
    const out = stripUndefined({ a: 1, b: undefined, c: "x" }) as Record<string, unknown>;
    expect(out).toEqual({ a: 1, c: "x" });
  });
  it("removes undefined nested inside objects (e.g. a purchase line)", () => {
    const line = { productId: "p1", name: "Ring", quantity: 2, unitCost: 100, price: undefined, prices: { retail: 800 } };
    const out = stripUndefined({ lines: [line] }) as { lines: Array<Record<string, unknown>> };
    expect(out.lines[0]).not.toHaveProperty("price");
    expect(out.lines[0].prices).toEqual({ retail: 800 });
  });
  it("removes undefined nested in arrays", () => {
    const out = stripUndefined([{ a: 1, b: undefined }, { c: undefined, d: 2 }]) as Array<Record<string, unknown>>;
    expect(out).toEqual([{ a: 1 }, { d: 2 }]);
  });
  it("leaves non-undefined nested objects intact (deep)", () => {
    const out = stripUndefined({ a: { b: { c: 1 } } }) as Record<string, unknown>;
    expect(out).toEqual({ a: { b: { c: 1 } } });
  });
});

describe("public card gallery", () => {
  it("projects at most five photos, primary first, without storage/private metadata", () => {
    const images = Array.from({ length: 7 }, (_, i) => ({ id: String(i), url: `https://example.com/${i}.jpg`, alt: `Foto ${i}`, order: i, isPrimary: i === 3, storagePath: `private/${i}` }));
    const result = projectPublicProductSummary(baseProduct({ images }), "olivia");
    expect(result.images).toEqual([3, 0, 1, 2, 4].map((i) => ({ url: images[i].url, alt: images[i].alt, width: null, height: null })));
    expect(result.imageUrl).toBe(images[3].url);
    expect(JSON.stringify(result.images)).not.toContain("storagePath");
    expect(images[0].id).toBe("0");
    const legacy = projectPublicProductSummary(baseProduct({ imageUrl: "https://example.com/legacy.jpg" }), "olivia");
    expect(legacy.images).toEqual([]);
    expect(legacy.imageUrl).toBe("https://example.com/legacy.jpg");
  });
});

describe("applyRelativeDeltas — reservas relativas al stock canónico (E1)", () => {
  it("applies deltas on top of the canonical quantities, not local absolutes", () => {
    // Device B reads 10 (canonical now 8 after device A reserved 2): delta -2 → 6.
    const result = applyRelativeDeltas(new Map([["p1", 8]]), new Map([["p1", -2]]));
    expect(result.updates).toEqual([{ productId: "p1", quantityOnHand: 6 }]);
    expect(result.skipped).toEqual([]);
  });

  it("skips products missing from canonical (deleted concurrently) instead of aborting", () => {
    const result = applyRelativeDeltas(new Map([["p1", 5], ["p2", undefined]]), new Map([["p1", -1], ["p2", -3]]));
    expect(result.updates).toEqual([{ productId: "p1", quantityOnHand: 4 }]);
    expect(result.skipped).toEqual(["p2"]);
  });

  it("handles positive and zero deltas", () => {
    const result = applyRelativeDeltas(new Map([["a", 1], ["b", 0]]), new Map([["a", 4], ["b", 0]]));
    expect(result.updates).toEqual([{ productId: "a", quantityOnHand: 5 }, { productId: "b", quantityOnHand: 0 }]);
  });
});

describe("#489 inventory publication", () => {
  it("normalizes legacy manual marks in summary and detail, preserving on-demand manual state", () => {
    const p = baseProduct({ quantityOnHand: 5, availability: "sold_out" });
    const inventory = { ...store, type: "inventory_tiered" as const };
    expect(projectPublicProductSummary(p, "santi", inventory).availability).toBe("available");
    expect(projectPublicProductDetail(p, "santi", [], inventory).availability).toBe("available");
    expect(projectPublicProductSummary(p, "santi", store).availability).toBe("sold_out");
    expect(projectPublicProductSummary({ ...p, quantityOnHand: -1, availability: "available" }, "santi", inventory).availability).toBe("sold_out");
    expect(projectPublicProductSummary({ ...p, quantityOnHand: undefined, variants: [{ id: "silver", color: "Plata", quantityOnHand: 2, createdAt: "", updatedAt: "" }] }, "santi", inventory).availability).toBe("available");
  });
});

it("#489 public availability never subtracts a different color's shortage from sellable pieces", () => {
  const inventory = { ...store, type: "inventory_tiered" as const };
  const p = baseProduct({ availability: "sold_out", variants: [
    { id: "silver", color: "Plateado", quantityOnHand: 1, createdAt: "", updatedAt: "" },
    { id: "gold", color: "Dorado", quantityOnHand: -1, createdAt: "", updatedAt: "" },
  ] });
  expect(projectPublicProductSummary(p, "santi", inventory)).toMatchObject({ availability: "available", stockSignal: "disponible" });
  expect(p.variants?.map((v) => v.quantityOnHand)).toEqual([1, -1]);
});
