// #547 — segmented public catalog: pure packing, manifest and verification
// math. The PO decision (1-dic-2026, option B + C complement) replaces the
// monolithic publicCatalogs/{slug} products array with versioned SEGMENT docs
// packed by EFFECTIVE bytes, activated atomically through a small manifest.
//
// The emulator does NOT enforce Firestore's real limits (a 3.6 MB doc and a
// 506-write transaction were accepted there), so every budget here is
// enforced BY US before any write — the constants carry the margin and the
// tests inject rejections to prove fail-closed behavior.
export const SEGMENT_TARGET_BYTES = 700 * 1024; // packing goal (~32% margin under 1 MiB)
export const SEGMENT_MAX_BYTES = 900 * 1024; // hard validation gate before activation
export const SEGMENT_DOC_OVERHEAD_BYTES = 512; // doc envelope around the products array
export const MAX_BATCH_WRITES = 400; // per writeBatch (500 limit, margin)

/** A summary exceeded the per-segment budget on its own — named so the UI can
 * say WHICH piece and how big, before anything is written or activated. */
export class PublicCatalogPieceTooLargeError extends Error {
  constructor(readonly productSlug: string, readonly bytes: number, readonly maxBytes: number) {
    super(`La ficha "${productSlug}" proyecta ${bytes} bytes y rebasa el máximo de ${maxBytes} por segmento; reduce sus datos públicos antes de publicar.`);
    this.name = "PublicCatalogPieceTooLargeError";
  }
}

/** The post-write readback did not match the plan — the candidate NEVER
 * activates; the previous version stays serving. */
export class PublicCatalogVerifyError extends Error {
  constructor(readonly reason: string) {
    super(`La verificación de la publicación falló (${reason}); la versión anterior sigue activa.`);
    this.name = "PublicCatalogVerifyError";
  }
}

/** The origin changed while the publication was in flight — abandoned with a
 * diagnostic, never activating stale data. */
export class PublicCatalogConflictError extends Error {
  constructor(readonly changedSlugs: string[]) {
    const affected = changedSlugs.slice(0, 3).join(", ");
    super(`El catálogo cambió mientras se publicaba${affected ? ` (${affected}${changedSlugs.length > 3 ? "…" : ""})` : ""}; vuelve a publicar.`);
    this.name = "PublicCatalogConflictError";
  }
}

export type SegmentLimits = {
  targetBytes: number;
  maxBytes: number;
  overheadBytes: number;
  maxBatchWrites: number;
};

export const DEFAULT_SEGMENT_LIMITS: SegmentLimits = {
  targetBytes: SEGMENT_TARGET_BYTES,
  maxBytes: SEGMENT_MAX_BYTES,
  overheadBytes: SEGMENT_DOC_OVERHEAD_BYTES,
  maxBatchWrites: MAX_BATCH_WRITES,
};

/** Effective serialized size of a Firestore-shaped value. TextEncoder gives
 * real UTF-8 bytes (URLs are ASCII, but names/descriptions are not). */
export function serializedBytes(value: unknown): number {
  const json = JSON.stringify(value);
  if (typeof TextEncoder !== "undefined") return new TextEncoder().encode(json).length;
  return json.length;
}

export type PackedSegment = {
  index: number;
  products: Array<Record<string, unknown>>;
  bytes: number;
};

/** Deterministic segment doc id: {slug}__{version}__{index}. Retrying the same
 * execution (same version id) rewrites the same docs — idempotent batches. */
export function segmentDocId(storeSlug: string, version: string, index: number): string {
  return `${storeSlug}__${version}__${String(index).padStart(3, "0")}`;
}

/** Pack ordered summaries into segments by EFFECTIVE bytes: greedy in catalog
 * order, never splitting a piece, never exceeding maxBytes with a single
 * piece (that piece fails with the named error instead). */
export function packCatalogSegments(
  summaries: Array<Record<string, unknown>>,
  limits: SegmentLimits = DEFAULT_SEGMENT_LIMITS
): PackedSegment[] {
  const segments: PackedSegment[] = [];
  let current: PackedSegment = { index: 0, products: [], bytes: limits.overheadBytes };
  for (const summary of summaries) {
    const pieceBytes = serializedBytes(summary) + 2; // JSON list separators
    if (pieceBytes + limits.overheadBytes > limits.maxBytes) {
      const slug = typeof summary.productSlug === "string" ? summary.productSlug : "(sin slug)";
      throw new PublicCatalogPieceTooLargeError(slug, pieceBytes, limits.maxBytes - limits.overheadBytes);
    }
    if (current.products.length > 0 && current.bytes + pieceBytes > limits.targetBytes) {
      segments.push(current);
      current = { index: segments.length, products: [], bytes: limits.overheadBytes };
    }
    current.products.push(summary);
    current.bytes += pieceBytes;
  }
  if (current.products.length > 0) segments.push(current);
  return segments;
}

/** The manifest stored at publicCatalogs/{slug}: tiny, stable, anonymous-read.
 * `segmentOf` maps each product slug to its segment index so an incremental
 * edit finds its segment with ZERO extra reads. */
export type CatalogVersionSnapshot = {
  storeSlug: string;
  storeId: string;
  version: string;
  categories: Array<Record<string, unknown>>;
  segments: Array<{ id: string; index: number; count: number; bytes: number }>;
  segmentOf: Record<string, number>;
  fingerprint: string;
  publishedAt: string;
};

export type CatalogManifest = CatalogVersionSnapshot & {
  /** Previous activated projection retained for an explicit atomic rollback. */
  rollback?: CatalogVersionSnapshot;
};

export function buildCatalogManifest(input: {
  storeSlug: string;
  storeId: string;
  version: string;
  categories: Array<Record<string, unknown>>;
  segments: PackedSegment[];
  fingerprint: string;
  publishedAt: string;
}): CatalogManifest {
  const segmentOf: Record<string, number> = {};
  for (const segment of input.segments) {
    for (const summary of segment.products) {
      const slug = summary.productSlug;
      if (typeof slug === "string") segmentOf[slug] = segment.index;
    }
  }
  return {
    storeSlug: input.storeSlug,
    storeId: input.storeId,
    version: input.version,
    categories: input.categories,
    segments: input.segments.map((segment) => ({
      id: segmentDocId(input.storeSlug, input.version, segment.index),
      index: segment.index,
      count: segment.products.length,
      bytes: segment.bytes,
    })),
    segmentOf,
    fingerprint: input.fingerprint,
    publishedAt: input.publishedAt,
  };
}

/** Post-write verification: the segments read back must cover EVERY planned
 * piece, in order, belonging to this store/version, within the byte gate. */
export function verifySegmentReadback(
  manifest: CatalogManifest,
  readSegments: Array<{ id: string; data: Record<string, unknown> }>,
  limits: SegmentLimits = DEFAULT_SEGMENT_LIMITS
): void {
  const byIndex = new Map<number, Record<string, unknown>>();
  for (const { id, data } of readSegments) {
    if (id !== segmentDocId(manifest.storeSlug, manifest.version, Number(data.index))) {
      throw new PublicCatalogVerifyError(`segmento ${id} no corresponde a la versión ${manifest.version}`);
    }
    if (data.storeId !== manifest.storeId || data.storeSlug !== manifest.storeSlug) {
      throw new PublicCatalogVerifyError(`segmento ${id} no pertenece a la tienda`);
    }
    byIndex.set(Number(data.index), data);
  }
  let total = 0;
  for (const meta of manifest.segments) {
    const data = byIndex.get(meta.index);
    if (!data) throw new PublicCatalogVerifyError(`falta el segmento ${meta.index}`);
    const products = data.products;
    if (!Array.isArray(products) || products.length !== meta.count) {
      throw new PublicCatalogVerifyError(`el segmento ${meta.index} declara ${meta.count} fichas y se leyeron ${Array.isArray(products) ? products.length : 0}`);
    }
    const bytes = serializedBytes(products) + limits.overheadBytes;
    if (bytes > limits.maxBytes) {
      throw new PublicCatalogVerifyError(`el segmento ${meta.index} mide ${bytes} bytes (máximo ${limits.maxBytes})`);
    }
    total += meta.count;
  }
  const expected = Object.keys(manifest.segmentOf).length;
  if (total !== expected) {
    throw new PublicCatalogVerifyError(`${total} fichas en segmentos contra ${expected} en el manifiesto`);
  }
}

/** Stable fingerprint of the publication's ORIGIN (canonical products +
 * categories): order-independent over ids, sensitive to updatedAt edits. Used
 * to abandon a publication whose origin changed mid-flight. */
export function originFingerprint(
  products: Array<{ id: string; updatedAt?: string; slug?: string }>,
  categories: Array<{ id: string; updatedAt?: string; sortOrder?: number }>
): string {
  const productPart = products
    .map((p) => `${p.id}:${p.slug ?? ""}:${p.updatedAt ?? ""}`)
    .sort()
    .join("|");
  const categoryPart = categories
    .map((c) => `${c.id}:${c.sortOrder ?? 0}:${c.updatedAt ?? ""}`)
    .sort()
    .join("|");
  // djb2 over the concatenated parts — stable across sessions, no deps.
  let hash = 5381;
  for (let i = 0; i < productPart.length; i++) hash = ((hash * 33) ^ productPart.charCodeAt(i)) >>> 0;
  for (let i = 0; i < categoryPart.length; i++) hash = ((hash * 33) ^ categoryPart.charCodeAt(i)) >>> 0;
  return `fp_${hash.toString(16)}_${products.length}_${categories.length}`;
}
