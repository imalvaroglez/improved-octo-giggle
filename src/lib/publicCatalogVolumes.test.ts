import { describe, expect, it } from "vitest";
import {
  DEFAULT_SEGMENT_LIMITS,
  buildCatalogManifest,
  packCatalogSegments,
  serializedBytes,
} from "./publicCatalogSegments";

// #547 — the delivery report's BEFORE/AFTER table, computed from the same
// fixtures the contract names (compact ~1.8 KiB/ficha; heavy with 12 variants
// and ~130-char URLs). The numbers print with the suite run and the budget
// invariants are ASSERTED, so a regression fails instead of quietly growing.

const compact = (i: number): Record<string, unknown> => ({
  productSlug: `pieza-${i}`,
  storeId: "s1",
  storeSlug: "olivia",
  name: `Pieza ${i} ${"x".repeat(60)}`,
  sku: `OLI-${String(i).padStart(4, "0")}`,
  publicDescription: "Descripción de la pieza con texto realista. ".repeat(2),
  imageUrl: `https://storage.googleapis.com/store-os-dev.appspot.com/products/s1/p${i}/${"a".repeat(40)}.jpg`,
  availability: "disponible",
  finish: i % 2 === 0 ? "Plateado" : "Dorado",
  isFeatured: false,
  isNew: false,
  canInquire: true,
  categoryIds: ["c1"],
  sortOrder: i,
  stockSignal: "disponible",
  price: 1000 + i,
  prices: { t_retail: 1000 + i, t_girly: 900 + i, t_iconic: 800 + i },
});

const heavy = (i: number): Record<string, unknown> => ({
  ...compact(i),
  variants: Array.from({ length: 12 }, (_, v) => ({
    id: `v${v}`,
    color: `Color ${v} ${"c".repeat(24)}`,
    imageUrl: `https://storage.googleapis.com/store-os-dev.appspot.com/products/s1/p${i}/v${v}/${"u".repeat(90)}.jpg`,
    stockSignal: v % 3 === 0 ? "pocas" : "disponible",
    sizes: Array.from({ length: 4 }, (_, size) => ({
      id: `s${size + 4}`,
      size: String(size + 4),
      stockSignal: size % 2 === 0 ? "disponible" : "agotado",
    })),
  })),
});

describe("#547 informe por volumen (compacta y pesada)", () => {
  for (const [mixName, make] of [["compacta", compact], ["pesada", heavy]] as const) {
    it.each([300, 600, 1000, 2000] as const)(
      `mezcla ${mixName} · %s fichas: segmentos dentro de presupuesto y catálogo íntegro`,
      (count) => {
        const summaries = Array.from({ length: count }, (_, i) => make(i));
        const beforeBytes = serializedBytes({ products: summaries }); // monolítico hipotético
        const segments = packCatalogSegments(summaries);
        const manifest = buildCatalogManifest({
          storeSlug: "olivia",
          storeId: "s1",
          version: "v_report",
          categories: [{ id: "c1", name: "Anillos", slug: "anillos", sortOrder: 1 }],
          segments,
          fingerprint: "fp",
          publishedAt: "2026-12-01T00:00:00.000Z",
        });
        const total = segments.reduce((sum, s) => sum + s.products.length, 0);
        expect(total).toBe(count);
        for (const segment of segments) {
          expect(segment.bytes).toBeLessThanOrEqual(DEFAULT_SEGMENT_LIMITS.targetBytes);
        }
        expect(serializedBytes(manifest)).toBeLessThanOrEqual(256 * 1024);
        // The delivery report's row (prints with the run):
        // volume | K | max segment bytes | manifest bytes | monolithic bytes
        const maxSeg = Math.max(...segments.map((s) => s.bytes));
        console.log(
          `[547-report] ${mixName} ${count} fichas → K=${segments.length} maxSeg=${maxSeg}B manifest=${serializedBytes(manifest)}B monolitico=${beforeBytes}B`
        );
      }
    );
  }
});
