// @vitest-environment jsdom
import { describe, it, expect, beforeEach } from "vitest";
import {
  loadCart,
  saveCart,
  addToCart,
  setCartQty,
  removeCartLine,
  refreshCart,
  refreshCartLines,
  cartItemsForPublicProduct,
  pruneCartLines,
  cartPieces,
  cartItemFromPublicProduct,
  type CartLine,
} from "./cart";

const line = (productSlug: string, name: string, qty = 1): CartLine => ({
  productSlug,
  name,
  sku: `SKU-${productSlug}`,
  qty,
});

beforeEach(() => {
  localStorage.clear();
});

describe("cart persistence por tienda", () => {
  it("normaliza la misma línea para resumen público y detalle", () => {
    expect(cartItemFromPublicProduct({
      productSlug: "p1",
      name: "Anillo",
      prices: { t_retail: 140 },
      stockSignal: "agotado",
    })).toEqual({
      productSlug: "p1",
      name: "Anillo",
      sku: "p1",
      image: undefined,
      unitPrices: { t_retail: 140 },
      inquire: true,
    });
  });

  it("guarda y carga por slug; otra tienda no ve el carrito", () => {
    saveCart("olivia", [line("p1", "Anillo Blossom", 2)]);
    expect(loadCart("olivia")).toEqual([line("p1", "Anillo Blossom", 2)]);
    expect(loadCart("santi")).toEqual([]);
  });

  it("JSON corrupto se descarta y el carrito arranca limpio", () => {
    localStorage.setItem("store-os:cart:olivia", "{not json");
    expect(loadCart("olivia")).toEqual([]);
    // tras la corrupción, un ciclo normal de save/load funciona
    saveCart("olivia", [line("p1", "Anillo Blossom", 1)]);
    expect(loadCart("olivia")).toHaveLength(1);
  });

  it("una versión de esquema desconocida se descarta", () => {
    localStorage.setItem(
      "store-os:cart:olivia",
      JSON.stringify({ v: 999, lines: [line("p1", "X")] })
    );
    expect(loadCart("olivia")).toEqual([]);
  });
});

describe("cart mutations", () => {
  it("addToCart acumula cantidad en la línea existente y conserva el orden", () => {
    let lines = addToCart("olivia", { productSlug: "p1", name: "Anillo Blossom", sku: "SKU-p1" });
    lines = addToCart("olivia", { productSlug: "p2", name: "Aretes Luna", sku: "SKU-p2" });
    lines = addToCart("olivia", { productSlug: "p1", name: "Anillo Blossom", sku: "SKU-p1" });
    expect(lines.map((l) => [l.productSlug, l.qty])).toEqual([["p1", 2], ["p2", 1]]);
    // y quedó persistido
    expect(loadCart("olivia")).toHaveLength(2);
  });

  it("setCartQty actualiza y elimina al llegar a 0", () => {
    saveCart("olivia", [line("p1", "Anillo Blossom", 1), line("p2", "Aretes Luna", 1)]);
    expect(setCartQty("olivia", "p1", 4).find((l) => l.productSlug === "p1")?.qty).toBe(4);
    const after = setCartQty("olivia", "p2", 0);
    expect(after.map((l) => l.productSlug)).toEqual(["p1"]);
    expect(loadCart("olivia").map((l) => l.productSlug)).toEqual(["p1"]);
  });

  it("removeCartLine quita solo esa línea", () => {
    saveCart("olivia", [line("p1", "A", 1), line("p2", "B", 2), line("p3", "C", 3)]);
    expect(removeCartLine("olivia", "p2").map((l) => l.productSlug)).toEqual(["p1", "p3"]);
  });

  it("actualiza precios públicos de un carrito persistido sin cambiar cantidades", () => {
    saveCart("olivia", [line("p1", "Nombre anterior", 3)]);
    const refreshed = refreshCart("olivia", [{
      productSlug: "p1",
      name: "Anillo Blossom",
      sku: "SKU-p1",
      unitPrices: { t_retail: 140, t_wholesale: 105, t_reseller: 55 },
    }]);
    expect(refreshed[0]).toMatchObject({
      name: "Anillo Blossom",
      qty: 3,
      unitPrices: { t_retail: 140, t_wholesale: 105, t_reseller: 55 },
    });
    expect(loadCart("olivia")[0].qty).toBe(3);
  });
});

describe("cart proyección al renderizar", () => {
  it("descarta en silencio líneas cuya pieza ya no está en el catálogo público", () => {
    const lines = [line("p1", "A", 1), line("p2", "B", 2), line("p3", "C", 1)];
    const pruned = pruneCartLines(lines, new Set(["p1", "p3"]));
    expect(pruned.map((l) => l.productSlug)).toEqual(["p1", "p3"]);
  });

  it("cartPieces suma cantidades", () => {
    expect(cartPieces([line("p1", "A", 2), line("p2", "B", 3)])).toBe(5);
    expect(cartPieces([])).toBe(0);
  });
});

describe("localStorage de solo-escritura-rota (#276)", () => {
  it("saveCart no tumba nada cuando setItem lanza; el carrito sigue en memoria", () => {
    const original = window.localStorage.setItem.bind(window.localStorage);
    window.localStorage.setItem = () => {
      throw new DOMException("quota", "QuotaExceededError");
    };
    try {
      expect(() => saveCart("olivia", [{ productSlug: "p1", qty: 2, unitPrice: 90, name: "X" } as never])).not.toThrow();
      const lines = addToCart("olivia", { productSlug: "p2", qty: 1, unitPrice: 50, name: "Y" } as never);
      expect(lines.length).toBeGreaterThan(0);
    } finally {
      window.localStorage.setItem = original;
    }
  });
});

describe("#461 combinaciones color × talla en la bolsa", () => {
  const source = {
    productSlug: "anillo-sol",
    name: "Anillo Sol",
    prices: { t_retail: 140 },
    variants: [
      { id: "v_dorado", color: "Dorado", stockSignal: "disponible", prices: { t_retail: 165 }, sizes: [
        { id: "s4", size: "4", stockSignal: "disponible" },
        { id: "s6", size: "6", stockSignal: "agotado" },
      ] },
      { id: "v_plateado", color: "Plateado", stockSignal: "disponible", sizes: [
        { id: "s8", size: "8", stockSignal: "disponible" },
      ] },
      { id: "v_rosa", color: "Rosa", stockSignal: "disponible" },
    ],
  };

  it("una línea por combinación: dos tallas del mismo color son renglones separados; sin tallas se queda a nivel color", () => {
    const items = cartItemsForPublicProduct(source, "inventory_tiered");
    expect(items.map((i) => i.productSlug)).toEqual([
      "anillo-sol",
      "anillo-sol~v_dorado~s4",
      "anillo-sol~v_dorado~s6",
      "anillo-sol~v_plateado~s8",
      "anillo-sol~v_rosa",
    ]);
    expect(items.find((i) => i.productSlug === "anillo-sol~v_dorado~s6")).toMatchObject({
      name: "Anillo Sol · Dorado · 6",
      inquire: true, // talla agotada
    });
    expect(items.find((i) => i.productSlug === "anillo-sol~v_dorado~s4")).toMatchObject({
      name: "Anillo Sol · Dorado · 4",
      inquire: false,
      unitPrices: { t_retail: 165 },
    });
    expect(items.find((i) => i.productSlug === "anillo-sol~v_rosa")).toMatchObject({ name: "Anillo Sol · Rosa" });
  });

  it("prune conserva renglones de combinación mientras el diseño exista (slug base)", () => {
    const lines = [line("anillo-sol~v_dorado~s4", "Anillo Sol · Dorado · 4", 2)];
    expect(pruneCartLines(lines, new Set(["anillo-sol"]))).toHaveLength(1);
  });

  it("una selección retirada se marca para volver a elegir, sin sustituir ni borrar en silencio", () => {
    const persisted = [
      line("anillo-sol~v_dorado~s4", "Anillo Sol · Dorado · 4", 2),
      line("anillo-sol~v_dorado~s6", "Anillo Sol · Dorado · 6", 1),
    ];
    // s6 retirada: ya no existe esa combinación en la proyección actual
    const current = cartItemsForPublicProduct({
      ...source,
      variants: source.variants.map((v) => (v.id === "v_dorado" ? { ...v, sizes: [v.sizes![0]] } : v)),
    }, "inventory_tiered");
    const refreshed = refreshCartLines(persisted, current);
    expect(refreshed.find((l) => l.productSlug.endsWith("~s4"))?.missingOption).toBeUndefined();
    expect(refreshed.find((l) => l.productSlug.endsWith("~s6"))?.missingOption).toBe(true);
    expect(refreshed.find((l) => l.productSlug.endsWith("~s6"))?.qty).toBe(1); // no se borra sola
  });

  it("la marca se retira cuando la combinación vuelve a existir", () => {
    const persisted = [{ ...line("anillo-sol~v_dorado~s6", "Anillo Sol · Dorado · 6", 1), missingOption: true as const }];
    const current = cartItemsForPublicProduct(source, "inventory_tiered");
    expect(refreshCartLines(persisted, current).find((l) => l.productSlug.endsWith("~s6"))?.missingOption).toBeUndefined();
  });
});
