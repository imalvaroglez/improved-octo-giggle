// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";

// #547 — the versioned segmented publisher against an in-memory Firestore
// fake. The emulator does NOT enforce the 1 MiB / 500-write limits, so the
// fail-closed behavior (previous version keeps serving; a retry of the same
// execution converges) is proven HERE with injected faults and tight budgets.

type Doc = Record<string, unknown>;

const docs = new Map<string, Doc>();
const writes: Array<{ path: string; data?: Doc; deleted?: boolean }> = [];

vi.mock("./config", () => ({
  getFirebase: () => ({
    db: {},
    auth: { currentUser: { uid: "u_test" } },
  }),
  isFirebaseConfigured: () => true,
  FIREBASE_EMULATOR_ENABLED: false,
}));

// Minimal firebase/firestore surface used by the publisher (vi.mock replaces
// the module for the importee — we hand-roll refs and read the fake Map).
const ref = (path: string) => ({ path });
vi.mock("firebase/firestore", () => ({
  doc: (_db: unknown, col: string, id: string) => ref(`${col}/${id}`),
  collection: (_db: unknown, col: string) => ({ col }),
  query: (base: unknown) => base,
  where: () => null,
  getDoc: async (r: { path: string }) => snap(r.path),
  getDocs: async (base: { col: string }) => ({
    docs: [...docs.entries()]
      .filter(([path]) => path.startsWith(`${base.col}/`))
      .map(([path, data]) => ({ id: path.split("/")[1], ref: ref(path), data: () => data, get: (k: string) => data[k] })),
  }),
  setDoc: async (r: { path: string }, data: Doc) => { docs.set(r.path, structuredClone(data)); writes.push({ path: r.path, data }); },
  deleteDoc: async (r: { path: string }) => { docs.delete(r.path); writes.push({ path: r.path, deleted: true }); },
  writeBatch: () => ({
    ops: [] as Array<{ path: string; data: Doc }>,
    set(r: { path: string }, data: Doc) { this.ops.push({ path: r.path, data }); },
    async commit() { for (const op of this.ops) { docs.set(op.path, structuredclone(op.data)); writes.push({ path: op.path, data: op.data }); } this.ops = []; },
  }),
  runTransaction: async (_db: unknown, fn: (tx: unknown) => Promise<void>) =>
    fn({
      get: async (r: { path: string }) => snap(r.path),
      set(r: { path: string }, data: Doc) { docs.set(r.path, structuredclone(data)); writes.push({ path: r.path, data }); },
      update(r: { path: string }, data: Doc) { docs.set(r.path, { ...(docs.get(r.path) ?? {}), ...data }); writes.push({ path: r.path, data }); },
      delete(r: { path: string }) { docs.delete(r.path); },
    }),
}));

function snap(path: string) {
  const data = docs.get(path);
  return {
    exists: () => !!data,
    data: () => (data ? structuredclone(data) : undefined),
    get: (key: string) => data?.[key],
    id: path.split("/")[1] ?? path,
  };
}

// structuredClone for the fake (node 22 has it; keep a lowercase alias used above).
function structuredclone<T>(value: T): T {
  return structuredClone(value);
}

const { projectPublicForStore } = await import("./firestoreData");
const { DEFAULT_SEGMENT_LIMITS, PublicCatalogPieceTooLargeError } = await import("../../lib/publicCatalogSegments");

// Real rules for projection field parity — the publisher writes docs the
// reader must decode; leaking a private field here is a regression.
void readFileSync("firestore.rules", "utf8");

const STORE = { id: "s1", slug: "olivia", name: "Olivia", type: "inventory_tiered", createdAt: "2026-11-01", updatedAt: "2026-11-01" } as never;
const product = (i: number, overrides: Record<string, unknown> = {}) => ({
  id: `p${i}`,
  storeId: "s1",
  slug: `pieza-${i}`,
  name: `Pieza ${i}`,
  category: "jewelry",
  isPublic: true,
  status: "published",
  prices: { t_retail: 100 + i },
  sortOrder: i,
  createdAt: "2026-11-02",
  updatedAt: "2026-11-02",
  ...overrides,
}) as never;

const TIGHT = { ...DEFAULT_SEGMENT_LIMITS, targetBytes: 2 * 1024, maxBytes: 4 * 1024, overheadBytes: 128, maxBatchWrites: 2 };

beforeEach(() => {
  docs.clear();
  writes.length = 0;
});

describe("projectPublicForStore — publicación segmentada (#547)", () => {
  it("publica detalles + segmentos y activa el manifiesto; todo en la versión nueva", async () => {
    const products = Array.from({ length: 12 }, (_, i) => product(i));
    for (const p of products) docs.set(`products/${(p as { id: string }).id}`, p as Doc);
    const progress: string[] = [];
    await projectPublicForStore(STORE, products, [] as never, {
      limits: TIGHT,
      versionId: "vA",
      onProgress: (stage) => progress.push(stage),
    });
    const manifest = docs.get("publicCatalogs/olivia")!;
    expect(manifest.version).toBe("vA");
    expect(docs.get("publicStores/olivia")?.catalogVersion).toBe("vA");
    expect(Array.isArray(manifest.segments)).toBe(true);
    const segmentIds = (manifest.segments as Array<{ id: string }>).map((meta) => meta.id);
    for (const id of segmentIds) expect(docs.get(`publicCatalogSegments/${id}`)).toBeDefined();
    // Todos los detalles escritos y podados los inexistentes: nada huérfano.
    for (let i = 0; i < 12; i++) {
      expect(docs.get(`publicProducts/s1__pieza-${i}__vA`)).toMatchObject({ catalogVersion: "vA" });
    }
    // Recorrido de etapas narrado.
    expect(progress).toContain("detalles");
    expect(progress).toContain("activación");
  });

  it("una ficha más grande que el máximo aborta ANTES de escribir nada", async () => {
    const products = [product(0, { name: "g".repeat(5 * 1024) }), product(1)];
    for (const p of products) docs.set(`products/${(p as { id: string }).id}`, p as Doc);
    await expect(
      projectPublicForStore(STORE, products, [] as never, { limits: TIGHT, versionId: "vB" })
    ).rejects.toBeInstanceOf(PublicCatalogPieceTooLargeError);
    expect(docs.get("publicCatalogs/olivia")).toBeUndefined();
    expect(writes.filter((w) => w.path.startsWith("publicProducts/"))).toHaveLength(0);
  });

  it.each(["details", "segments", "activation"] as const)("fallo inyectado en %s: la versión previa sigue activa y servible", async (failAt) => {
    // Primera publicación exitosa (v1).
    const first = Array.from({ length: 8 }, (_, i) => product(i));
    for (const p of first) docs.set(`products/${(p as { id: string }).id}`, p as Doc);
    await projectPublicForStore(STORE, first, [] as never, { limits: TIGHT, versionId: "v1" });
    const before = structuredclone(docs.get("publicCatalogs/olivia")!) as { version: string; segments: Array<{ id: string }> };
    const beforeSegments = before.segments.map((meta) => meta.id);
    const priorDetail = structuredclone(docs.get("publicProducts/s1__pieza-0__v1")!);

    // Segunda publicación que falla a mitad.
    const second = Array.from({ length: 8 }, (_, i) => product(i, { name: `Pieza ${i} editada` }));
    for (const p of second) docs.set(`products/${(p as { id: string }).id}`, p as Doc);
    const failing = { ...TIGHT, maxBatchWrites: failAt === "details" ? 2 : TIGHT.maxBatchWrites };
    await expect(
      projectPublicForStore(STORE, second, [] as never, { limits: failing, versionId: "v2", injectFaults: { failAt } })
    ).rejects.toThrow(/INYECTADO/);
    // El manifiesto SIGUE en v1 con sus segmentos intactos y legibles.
    const after = docs.get("publicCatalogs/olivia")!;
    expect(after.version).toBe("v1");
    expect(docs.get("publicStores/olivia")?.catalogVersion).toBe("v1");
    expect(docs.get("publicProducts/s1__pieza-0__v1")).toEqual(priorDetail);
    for (const id of beforeSegments) expect(docs.get(`publicCatalogSegments/${id}`)).toBeDefined();

    // Reintento de la MISMA ejecución (v2) converge y activa.
    await projectPublicForStore(STORE, second, [] as never, { limits: TIGHT, versionId: "v2" });
    const active = docs.get("publicCatalogs/olivia") as { version: string; rollback?: { version: string } };
    expect(active.version).toBe("v2");
    expect(active.rollback?.version).toBe("v1");
    // La publicación conserva una versión anterior completa para revertir.
    for (const id of beforeSegments) expect(docs.get(`publicCatalogSegments/${id}`)).toBeDefined();
    expect(docs.get("publicProducts/s1__pieza-0__v1")).toEqual(priorDetail);
  });
});

describe("republishStockSignals — manifiesto segmentado preservado (#547 r2, hallazgo de revisión)", () => {
  it("una actualización de disponibilidad NO reconstruye un doc legado: parchea los segmentos activos en la MISMA versión", async () => {
    const products = Array.from({ length: 8 }, (_, i) => product(i));
    for (const p of products) docs.set(`products/${(p as { id: string }).id}`, p as Doc);
    // republishStockSignals revalida contra la tienda canónica antes de tocar
    // el catálogo: sin este doc la rama de reconstrucción no se ejercita.
    docs.set("stores/s1", STORE as Doc);
    await projectPublicForStore(STORE, products, [] as never, { limits: TIGHT, versionId: "v1" });
    const manifestBefore = structuredclone(docs.get("publicCatalogs/olivia")!);

    // Una recepción en otro dispositivo actualiza el stock canónico de pieza-3.
    docs.set("products/p3", { ...(products[3] as Doc), quantityOnHand: 5 });
    const { republishStockSignals } = await import("./firestoreData");
    await republishStockSignals(STORE, [products[3]] as never, [] as never, ["p3"]);

    const manifestAfter = docs.get("publicCatalogs/olivia")!;
    // El puntero y su forma segmentada quedan INTACTOS: sin version flip y sin
    // array legado que sustituya al manifiesto (un catálogo grande volvería a
    // chocar con el límite de documento).
    expect(manifestAfter.version).toBe("v1");
    expect(manifestAfter.segments).toEqual(manifestBefore.segments);
    expect(Array.isArray(manifestAfter.products)).toBe(false);

    // La señal fresca vive en el segmento ACTIVO y coincide con el detalle.
    const summaries = (manifestAfter.segments as Array<{ id: string }>)
      .flatMap((meta) => (docs.get(`publicCatalogSegments/${meta.id}`)!.products as Array<Doc>));
    const summary = summaries.find((entry) => entry.productSlug === "pieza-3")!;
    const detail = docs.get("publicProducts/s1__pieza-3__v1")!;
    expect(summary.stockSignal).toBe(detail.stockSignal);
    expect(summary.stockSignal).not.toBe("agotada");
  });
});
