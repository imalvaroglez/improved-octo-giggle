import { describe, expect, it } from "vitest";
import {
  DEFAULT_SEGMENT_LIMITS,
  buildCatalogManifest,
  originFingerprint,
  packCatalogSegments,
  segmentDocId,
  serializedBytes,
  verifySegmentReadback,
  PublicCatalogConflictError,
  PublicCatalogPieceTooLargeError,
  PublicCatalogVerifyError,
  type SegmentLimits,
} from "./publicCatalogSegments";

// #547 — packing by EFFECTIVE bytes with the four contract volumes (300,
// 600, 1,000, 2,000 fichas) and the two real mixes measured in the issue:
// compact (~1.8 KiB/ficha) and heavy-with-variants. The emulator does NOT
// enforce Firestore's limits, so the budgets are enforced here.

const summary = (i: number, bytesSeed = "x"): Record<string, unknown> => ({
  productSlug: `pieza-${i}`,
  storeId: "s1",
  name: `Pieza ${i} ${bytesSeed.repeat(40)}`,
  imageUrl: `https://storage.googleapis.com/b/o/p/${bytesSeed.repeat(30)}/${i}.jpg`,
  price: 100 + i,
  sortOrder: i,
  stockSignal: "disponible",
});

describe("conflicto de catálogo (#547)", () => {
  it("da un mensaje legible cuando la publicación perdió una carrera sin slugs identificables", () => {
    expect(new PublicCatalogConflictError([]).message).not.toContain("()");
  });
});

const heavySummary = (i: number): Record<string, unknown> => ({
  ...summary(i, "h".repeat(60)),
  variants: Array.from({ length: 12 }, (_, v) => ({
    id: `v${v}`,
    color: `Color ${v} ${"c".repeat(20)}`,
    imageUrl: `https://storage.googleapis.com/b/o/p/${"u".repeat(120)}/${i}-${v}.jpg`,
    stockSignal: "disponible",
  })),
  prices: { t_retail: 100 + i, t_girly: 90 + i, t_iconic: 80 + i },
});

const TINY: SegmentLimits = { ...DEFAULT_SEGMENT_LIMITS, targetBytes: 400, maxBytes: 500, overheadBytes: 64, maxBatchWrites: 10 };
// Mezcla: presupuesto suficiente para una ficha pesada (~8 KiB) pero no para dos.
const MIXED: SegmentLimits = { ...DEFAULT_SEGMENT_LIMITS, targetBytes: 6 * 1024, maxBytes: 16 * 1024, overheadBytes: 64, maxBatchWrites: 10 };

describe("packCatalogSegments (#547)", () => {
  it.each([
    ["compacta 300", 300, summary],
    ["compacta 600", 600, summary],
    ["compacta 1,000", 1000, summary],
    ["compacta 2,000", 2000, summary],
    ["pesada 300 (variantes)", 300, heavySummary],
    ["pesada 1,000 (variantes)", 1000, heavySummary],
  ] as const)("empaca %s por bytes: ni un segmento sobre el máximo y todas las fichas en orden", (_name, count, make) => {
    const summaries = Array.from({ length: count }, (_, i) => make(i));
    const segments = packCatalogSegments(summaries);
    expect(segments.reduce((sum, segment) => sum + segment.products.length, 0)).toBe(count);
    // Orden preservado: la concatenación reproduce los slugs de entrada.
    expect(segments.flatMap((segment) => segment.products.map((p) => p.productSlug))).toEqual(
      summaries.map((p) => p.productSlug)
    );
    for (const segment of segments) {
      expect(segment.bytes).toBeLessThanOrEqual(DEFAULT_SEGMENT_LIMITS.targetBytes);
    }
    expect(segments.length).toBeGreaterThan(0);
  });

  it("una ficha individual más grande que el máximo falla con el error nombrado ANTES de escribir", () => {
    const giant = { ...summary(0), name: "g".repeat(600 * 1024) };
    expect(() => packCatalogSegments([giant], TINY)).toThrow(PublicCatalogPieceTooLargeError);
    try {
      packCatalogSegments([giant], TINY);
    } catch (error) {
      expect((error as PublicCatalogPieceTooLargeError).productSlug).toBe("pieza-0");
    }
  });

  it("segmentos variables por bytes, no por conteo fijo: mezcla compacta+pesada parte donde toca", () => {
    const summaries = [...Array.from({ length: 6 }, (_, i) => summary(i)), heavySummary(6), heavySummary(7)];
    const segments = packCatalogSegments(summaries, MIXED);
    const counts = segments.map((segment) => segment.products.length);
    expect(new Set(counts).size).toBeGreaterThan(1); // no es un conteo fijo
    expect(segments.reduce((sum, s) => sum + s.products.length, 0)).toBe(8);
  });
});

describe("manifest + readback (#547)", () => {
  const summaries = Array.from({ length: 12 }, (_, i) => summary(i));
  const segments = packCatalogSegments(summaries, TINY);
  const manifest = buildCatalogManifest({
    storeSlug: "olivia",
    storeId: "s1",
    version: "v_test",
    categories: [{ id: "c1", name: "Anillos", slug: "anillos", sortOrder: 1 }],
    segments,
    fingerprint: "fp_x",
    publishedAt: "2026-12-01T00:00:00.000Z",
  });

  it("el manifiesto mapea cada slug a su segmento y declara los ids deterministas", () => {
    expect(manifest.segments[0].id).toBe(segmentDocId("olivia", "v_test", 0));
    expect(Object.keys(manifest.segmentOf)).toHaveLength(12);
    expect(manifest.segmentOf["pieza-3"]).toBeDefined();
    expect(serializedBytes(manifest)).toBeLessThan(64 * 1024); // manifiesto pequeño
  });

  it("la verificación pasa con la lectura fiel y falla con conteo, tienda o tamaño alterados", () => {
    const read = segments.map((segment) => ({
      id: segmentDocId("olivia", "v_test", segment.index),
      data: { index: segment.index, storeId: "s1", storeSlug: "olivia", products: segment.products },
    }));
    expect(() => verifySegmentReadback(manifest, read, TINY)).not.toThrow();

    const dropped = read.slice(0, -1);
    expect(() => verifySegmentReadback(manifest, dropped, TINY)).toThrow(PublicCatalogVerifyError);

    const foreign = read.map((r, i) => (i === 0 ? { ...r, data: { ...r.data, storeId: "otra" } } : r));
    expect(() => verifySegmentReadback(manifest, foreign, TINY)).toThrow(/pertenece/);

    const inflated = read.map((r, i) =>
      i === 0 ? { ...r, data: { ...r.data, products: [...r.data.products, summary(999)] } } : r
    );
    expect(() => verifySegmentReadback(manifest, inflated, TINY)).toThrow(/declara/);
  });
});

describe("originFingerprint (#547)", () => {
  it("estable para el mismo origen; cambia con edición, alta o baja", () => {
    const products = [
      { id: "p1", slug: "a", updatedAt: "2026-12-01T10:00:00.000Z" },
      { id: "p2", slug: "b", updatedAt: "2026-12-01T11:00:00.000Z" },
    ];
    const categories = [{ id: "c1", sortOrder: 1 }];
    const base = originFingerprint(products, categories);
    // Orden de entrada irrelevante.
    expect(originFingerprint([...products].reverse(), categories)).toBe(base);
    // Una edición (updatedAt) cambia la huella.
    expect(originFingerprint([{ ...products[0], updatedAt: "2026-12-01T12:00:00.000Z" }, products[1]], categories)).not.toBe(base);
    // Alta/baja cambia la huella.
    expect(originFingerprint([products[0]], categories)).not.toBe(base);
  });
});
