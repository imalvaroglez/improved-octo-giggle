import { describe, expect, it } from "vitest";
import type { Order, OrderIncident, Product, PointEntry, Purchase } from "../types";
import { applyConversion, buildConversionPreview, pendingMovementsForSources, routeReservationsForConversion, type ConversionPreview } from "./variantConversion";
import { committedBreakdownForProduct } from "./inventory";

const now = "2026-11-22T12:00:00.000Z";

const main = (overrides: Partial<Product> = {}): Product => ({
  id: "p_main", storeId: "s1", name: "Anillo Sol", sku: "SOL", category: "jewelry", isPublic: true, status: "published",
  prices: { t_retail: 1400 },
  variants: [
    { id: "v_dorado", color: "Dorado", skuSuffix: "D", sku: "SOL-D", photos: [], createdAt: "", updatedAt: "",
      sizes: [{ id: "s_d6", size: "6", skuSuffix: "6", sku: "SOL-D-6", cost: 110, quantityOnHand: 2, createdAt: "", updatedAt: "" }] },
    { id: "v_plateado", color: "Plateado", skuSuffix: "P", sku: "SOL-P", photos: [], createdAt: "", updatedAt: "" },
  ],
  createdAt: "", updatedAt: "",
  ...overrides,
} as Product);

const origin = (id: string, overrides: Partial<Product> = {}): Product => ({
  id, storeId: "s1", name: `Anillo Sol ${id}`, sku: `SOL-X-${id}`, category: "jewelry", isPublic: true, status: "published",
  cost: 105, prices: { t_retail: 1350 }, quantityOnHand: 3,
  images: [{ id: `i_${id}`, url: `https://x.test/${id}.jpg`, order: 0, isPrimary: true }],
  createdAt: "", updatedAt: "",
  ...overrides,
} as Product);

const noPending = { orders: [] as Order[], purchases: [] as Purchase[], incidents: [] as OrderIncident[] };

describe("#461 conversión asistida — movimientos pendientes por origen", () => {
  const o1 = origin("o1");
  const sources = [o1];

  it("pedido con piezas por entregar bloquea su origen; entregado o cancelado sin piezas no", () => {
    const holding = { id: "ord1", storeId: "s1", status: "confirmed", items: [{ productId: "o1", productName: "X", quantity: 2, unitPrice: 100, subtotal: 200 }] } as never as Order;
    const delivered = { id: "ord2", storeId: "s1", status: "delivered", items: [{ productId: "o1", productName: "X", quantity: 2, unitPrice: 100, subtotal: 200 }] } as never as Order;
    expect(pendingMovementsForSources(sources, [holding], [], []).map((p) => [p.kind, p.productId])).toEqual([["order", "o1"]]);
    expect(pendingMovementsForSources(sources, [delivered], [], [])).toEqual([]);
  });

  it("compra sin recibir bloquea; recibida no", () => {
    const pendingPurchase = { id: "pur1", storeId: "s1", status: "ready", lines: [{ productId: "o1", name: "X", quantity: 5, unitCost: 10 }] } as never as Purchase;
    const received = { ...pendingPurchase, id: "pur2", status: "received" } as never as Purchase;
    expect(pendingMovementsForSources(sources, [], [pendingPurchase], []).map((p) => p.kind)).toEqual(["purchase"]);
    expect(pendingMovementsForSources(sources, [], [received], [])).toEqual([]);
  });

  it("incidencia abierta o acordada-sin-confirmar bloquea (propia o de reemplazo); confirmada no", () => {
    const opened = { id: "inc1", productId: "o1", productName: "X", quantity: 1, events: [{ id: "e1", at: now, by: "u", kind: "opened" }] } as never as OrderIncident;
    const agreed = { ...opened, id: "inc2", events: [...opened.events, { id: "e2", at: now, by: "u", kind: "resolution_agreed" }] } as never as OrderIncident;
    const confirmed = { ...agreed, id: "inc3", events: [...agreed.events, { id: "e3", at: now, by: "u", kind: "confirmed" }] } as never as OrderIncident;
    const replacement = { ...opened, id: "inc4", productId: "otro", replacement: { productId: "o1", productName: "X", unitPriceCents: 100, unitCostCents: 50, chargeDifference: false } } as never as OrderIncident;
    expect(pendingMovementsForSources(sources, [], [], [opened]).map((p) => p.kind)).toEqual(["return"]);
    expect(pendingMovementsForSources(sources, [], [], [agreed]).map((p) => p.kind)).toEqual(["return"]);
    expect(pendingMovementsForSources(sources, [], [], [confirmed])).toEqual([]);
    expect(pendingMovementsForSources(sources, [], [], [replacement]).map((p) => p.kind)).toEqual(["return"]);
  });
});

describe("#461 conversión asistida — vista previa", () => {
  it("muestra antes/después por origen con clave y costo; convertible sin pendientes ni diferencias", () => {
    const o1 = origin("o1", { quantityOnHand: 3, prices: { t_retail: 1400 } });
    const preview = buildConversionPreview(main(), [o1], [{ productId: "o1", color: "Dorado", size: "7" }], noPending);
    expect(preview.canConvert).toBe(true);
    expect(preview.blockers).toEqual([]);
    expect(preview.pending).toEqual([]);
    const row = preview.rows[0];
    expect(row).toMatchObject({
      productId: "o1", color: "Dorado", size: "7", sku: "SOL-X-o1", cost: 105,
      availableBefore: 3, committedBefore: 0, physicalBefore: 3, combinationAfter: 3,
    });
    expect(row.priceDifferences).toEqual([]);
  });

  it("permite encaminar una reserva activa a la combinación explícita y la muestra antes de confirmar", () => {
    const o1 = origin("o1", { quantityOnHand: 1, prices: { t_retail: 1400 } });
    const holding = {
      id: "order-held", storeId: "s1", customerId: "c1", items: [{ lineId: "line-1", productId: "o1", productName: "Reloj heredado", quantity: 2, unitPrice: 1400, subtotal: 2800 }],
      deposit: 0, orderStatus: "confirmed", paymentStatus: "unpaid", createdAt: now, updatedAt: now,
    } as unknown as Order;
    const preview = buildConversionPreview(main(), [o1], [{ productId: "o1", color: "Dorado", size: "7" }], { ...noPending, orders: [holding] });

    expect(preview.canConvert).toBe(true);
    expect(preview.pending).toEqual([]);
    expect(preview.reservationRoutes).toEqual([{ orderId: "order-held", productId: "o1", quantity: 2, color: "Dorado", size: "7" }]);
  });

  it("encamina solo piezas pendientes y conserva producto e importe históricos ya entregados", () => {
    const o1 = origin("o1", { quantityOnHand: 1, prices: { t_retail: 1400 } });
    const mapping = { productId: "o1", color: "Dorado", size: "7" };
    const converted = applyConversion(main(), [o1], [mapping], now).main;
    const holding = {
      id: "order-held", storeId: "s1", customerId: "c1", items: [{ lineId: "line-1", productId: "o1", productName: "Reloj heredado", quantity: 2, unitPrice: 1400, subtotal: 2800 }],
      deliveries: [{ id: "delivery-1", orderId: "order-held", storeId: "s1", deliveredAt: "2026-11-23", recordedAt: now, by: "u1", lines: [{ productId: "o1", quantity: 1 }] }],
      deposit: 0, orderStatus: "confirmed", paymentStatus: "unpaid", createdAt: now, updatedAt: now,
    } as unknown as Order;

    const routed = routeReservationsForConversion(holding, converted, [mapping]);
    const targetSize = converted.variants!.find((variant) => variant.color === "Dorado")!.sizes!.find((size) => size.size === "7")!;

    expect(routed.items).toHaveLength(2);
    expect(routed.items[0]).toMatchObject({
      productId: "o1", productName: "Reloj heredado", quantity: 1, unitPrice: 1400, subtotal: 1400,
    });
    expect(routed.items[1]).toMatchObject({
      productId: "p_main", convertedFromProductId: "o1", productName: "Reloj heredado",
      variantId: converted.variants!.find((variant) => variant.color === "Dorado")!.id,
      variantSizeId: targetSize.id, variantColor: "Dorado", variantSize: "7", quantity: 1, unitPrice: 1400, subtotal: 1400,
    });
    expect(routed.deliveries?.[0].lines[0]).toMatchObject({ productId: "o1", quantity: 1 });
    expect(committedBreakdownForProduct([routed], "s1", "p_main").total).toBe(1);
    expect(committedBreakdownForProduct([routed], "s1", "o1").total).toBe(0);
  });

  // ── Dictamen QA 23-nov ──
  it("mayor: precio distinto al unificar con un color EXISTENTE detiene la conversión y nombra ambas cifras", () => {
    const o1 = origin("o1", { quantityOnHand: 3 }); // $1,350 contra $1,400 del color Dorado
    const preview = buildConversionPreview(main(), [o1], [{ productId: "o1", color: "Dorado", size: "7" }], noPending);
    expect(preview.canConvert).toBe(false);
    expect(preview.blockers.join(" ")).toMatch(/Anillo Sol o1 tiene precios distintos.*origen \$1,350 · color Dorado \$1,400/);
    expect(preview.blockers.join(" ")).toMatch(/Fer decide cu[aá]l conservar/i);
    expect(preview.rows[0].priceDifferences).toEqual([{ level: "t_retail", origin: 1350, main: 1400 }]);
  });

  it("un nivel que sólo tiene el origen (o sólo el color) también detiene: no se cambia qué es vendible por inferencia", () => {
    const o1 = origin("o1", { prices: { t_retail: 1400, t_mayoreo: 900 } });
    const preview = buildConversionPreview(main(), [o1], [{ productId: "o1", color: "Dorado", size: "7" }], noPending);
    expect(preview.canConvert).toBe(false);
    expect(preview.blockers.join(" ")).toMatch(/t_mayoreo/);
    expect(preview.rows[0].priceDifferences).toContainEqual({ level: "t_mayoreo", origin: 900, main: undefined });
  });

  it("la comparación es contra los precios PROPIOS del color existente (#467), no contra el diseño", () => {
    const mainWithOwnPrices = main();
    mainWithOwnPrices.variants![0].prices = { t_retail: 1350 };
    const o1 = origin("o1", { prices: { t_retail: 1350 } }); // igual al color, distinto al diseño (1400)
    const preview = buildConversionPreview(mainWithOwnPrices, [o1], [{ productId: "o1", color: "Dorado", size: "7" }], noPending);
    expect(preview.canConvert).toBe(true);
    expect(preview.rows[0].priceDifferences).toEqual([]);
  });

  it("un color NUEVO conserva los precios del origen (#467): la misma diferencia no detiene", () => {
    const o1 = origin("o1", { prices: { t_retail: 1350 } });
    const preview = buildConversionPreview(main(), [o1], [{ productId: "o1", color: "Rosa", size: "6" }], noPending);
    expect(preview.canConvert).toBe(true);
    expect(preview.blockers).toEqual([]);
  });

  it("tienda de precio único: precio distinto detiene siempre (no hay precios por color que conservar)", () => {
    const simpleMain = main({ prices: undefined, price: 400, variants: main().variants!.map((v) => ({ ...v, prices: undefined })) });
    const o1 = origin("o1", { prices: undefined, price: 450 });
    expect(buildConversionPreview(simpleMain, [o1], [{ productId: "o1", color: "Dorado", size: "7" }], noPending).canConvert).toBe(false);
    expect(buildConversionPreview(simpleMain, [o1], [{ productId: "o1", color: "Rosa", size: "6" }], noPending).blockers.join(" ")).toMatch(/450.*400/);
    const same = origin("o1", { prices: undefined, price: 400 });
    expect(buildConversionPreview(simpleMain, [same], [{ productId: "o1", color: "Rosa", size: "6" }], noPending).canConvert).toBe(true);
  });

  it("crítico 3: el color existente tiene piezas contadas sin talla (5) — detener y explicar, en vez de volverlas 3", () => {
    const colorOnly = main({ variants: [{ id: "v_dorado", color: "Dorado", skuSuffix: "D", sku: "SOL-D", photos: [], quantityOnHand: 5, createdAt: "", updatedAt: "" }] });
    const o1 = origin("o1", { quantityOnHand: 3, prices: { t_retail: 1400 } });
    const preview = buildConversionPreview(colorOnly, [o1], [{ productId: "o1", color: "Dorado", size: "7" }], noPending);
    expect(preview.canConvert).toBe(false);
    expect(preview.blockers.join(" ")).toMatch(/color Dorado de la ficha principal tiene 5 piezas contadas sin talla/);
    expect(preview.blockers.join(" ")).toMatch(/reparte esas piezas/);
    // Un color sin existencia rastreada sí puede recibir su primera talla.
    const untracked = main({ variants: [{ ...colorOnly.variants![0], quantityOnHand: undefined }] });
    expect(buildConversionPreview(untracked, [o1], [{ productId: "o1", color: "Dorado", size: "7" }], noPending).canConvert).toBe(true);
  });

  it("la clave que tomaría la combinación nueva ya existe en el diseño: detiene y nombra la clave", () => {
    // El origen conserva su propia clave al fusionarse (SOL-D-6, ediciones manuales)…
    const o1 = origin("o1", { sku: "SOL-D-6", quantityOnHand: 3, prices: { t_retail: 1400 } });
    // …y el diseño ya tiene una talla con esa clave bajo otra etiqueta.
    const preview = buildConversionPreview(main(), [o1], [{ productId: "o1", color: "Dorado", size: "7" }], noPending);
    expect(preview.canConvert).toBe(false);
    expect(preview.blockers.join(" ")).toMatch(/clave SOL-D-6 ya la usa/);
    // Sin colisión se conserva la clave del origen.
    const free = buildConversionPreview(main(), [origin("o1", { prices: { t_retail: 1400 } })], [{ productId: "o1", color: "Dorado", size: "7" }], noPending);
    expect(free.canConvert).toBe(true);
  });

  it("la vista previa muestra el Físico del diseño antes y después: nunca baja", () => {
    const o1 = origin("o1", { quantityOnHand: 3, prices: { t_retail: 1400 } });
    const o2 = origin("o2", { quantityOnHand: 4, prices: { t_retail: 1400 } });
    const preview = buildConversionPreview(main(), [o1, o2], [
      { productId: "o1", color: "Dorado", size: "7" },
      { productId: "o2", color: "Plateado", size: "9" },
    ], noPending);
    expect(preview.mainPhysical).toEqual({ before: 9, after: 9 }); // 2 del diseño + 3 + 4
  });

  it("el comprometido vivo se muestra y se encamina con su referencia", () => {
    const o1 = origin("o1", { quantityOnHand: 3, prices: { t_retail: 1400 } });
    const holding = { id: "ord9", storeId: "s1", status: "confirmed", items: [{ productId: "o1", productName: "X", quantity: 2, unitPrice: 100, subtotal: 200 }] } as never as Order;
    const preview = buildConversionPreview(main(), [o1], [{ productId: "o1", color: "Dorado", size: "7" }], { ...noPending, orders: [holding] });
    expect(preview.canConvert).toBe(true);
    expect(preview.rows[0].committedBefore).toBe(2);
    // El estante del origen ya es neto de sus reservas: disponible = estante; físico = estante + comprometido.
    expect(preview.rows[0].availableBefore).toBe(3);
    expect(preview.rows[0].physicalBefore).toBe(5);
    expect(preview.pending).toEqual([]);
    expect(preview.reservationRoutes).toEqual([{ orderId: "ord9", productId: "o1", quantity: 2, color: "Dorado", size: "7" }]);
  });

  it("correspondencia inequívoca: dos orígenes a la MISMA combinación bloquean", () => {
    const sources = [origin("o1"), origin("o2")];
    const preview = buildConversionPreview(main(), sources, [
      { productId: "o1", color: "Dorado", size: "7" },
      { productId: "o2", color: "Dorado", size: "7" },
    ], noPending);
    expect(preview.canConvert).toBe(false);
    expect(preview.blockers.some((reason) => /misma combinación/.test(reason))).toBe(true);
  });

  it("un origen con colores propios bloquea (una ficha origen = una combinación); cuarentena bloquea", () => {
    const variantOrigin = origin("ov", { variants: [{ id: "v", color: "Dorado", photos: [], createdAt: "", updatedAt: "" }], quantityOnHand: undefined });
    const quarantined = origin("oq", { quantityQuarantined: 1 });
    const p1 = buildConversionPreview(main(), [variantOrigin], [{ productId: "ov", color: "Dorado", size: "7" }], noPending);
    expect(p1.canConvert).toBe(false);
    expect(p1.blockers.some((reason) => /se vende por color/.test(reason))).toBe(true);
    const p2 = buildConversionPreview(main(), [quarantined], [{ productId: "oq", color: "Dorado", size: "7" }], noPending);
    expect(p2.canConvert).toBe(false);
    expect(p2.blockers.join(" ")).toMatch(/cuarentena/);
  });

  it("existencia sin rastrear se conserva como tal (nunca cero) y costo desconocido sigue desconocido", () => {
    const o1 = origin("o1", { quantityOnHand: undefined, cost: undefined });
    const preview = buildConversionPreview(main(), [o1], [{ productId: "o1", color: "Plateado", size: "9" }], noPending);
    expect(preview.rows[0]).toMatchObject({ physicalBefore: undefined, combinationAfter: undefined, cost: undefined });
    const applied = applyConversion(main(), [o1], [{ productId: "o1", color: "Plateado", size: "9" }], now);
    const plateado = applied.main.variants!.find((v) => v.color === "Plateado")!;
    const talla = plateado.sizes!.find((s) => s.size === "9")!;
    expect(talla.quantityOnHand).toBeUndefined();
    expect(talla.cost).toBeUndefined();
  });
});

describe("#461 conversión asistida — aplicación pura", () => {
  it("mueve el estante SOLO a la combinación, archiva el origen con nota de fusión y conserva la identidad", () => {
    const o1 = origin("o1", { quantityOnHand: 3 });
    const applied = applyConversion(main(), [o1], [{ productId: "o1", color: "Dorado", size: "7" }], now);
    const dorado = applied.main.variants!.find((v) => v.id === "v_dorado")!;
    expect(dorado.sizes!.find((s) => s.size === "6")!.quantityOnHand).toBe(2); // intacta
    const nueva = dorado.sizes!.find((s) => s.size === "7")!;
    expect(nueva).toMatchObject({ sku: "SOL-X-o1", cost: 105, quantityOnHand: 3 });
    expect(dorado.quantityOnHand).toBeUndefined(); // nivel color sigue derivado
    // origen archivado, fuera de venta, con enlace interno
    const archived = applied.sources[0];
    expect(archived.status).toBe("archived");
    expect(archived.isPublic).toBe(false);
    expect(archived.mergedInto).toMatchObject({ productId: "p_main" });
    expect(archived.mergedInto!.variantId).toBe("v_dorado");
    expect(archived.mergedInto!.sizeId).toBe(nueva.id);
    expect(archived.sku).toBe("SOL-X-o1"); // identidad conservada
    expect(archived.quantityOnHand).toBe(0); // el estante se fue a la combinación
  });

  it("color nuevo se crea DESDE los datos del origen (galería y precios) sin recaptura", () => {
    const o1 = origin("o1");
    const applied = applyConversion(main(), [o1], [{ productId: "o1", color: "Rosa", size: "6" }], now);
    const rosa = applied.main.variants!.find((v) => v.color === "Rosa")!;
    expect(rosa.photos?.[0]?.url).toBe("https://x.test/o1.jpg");
    expect(rosa.sizes![0]).toMatchObject({ size: "6", sku: "SOL-X-o1", quantityOnHand: 3 });
  });

  it("segunda ronda sobre el mismo diseño suma a sus combinaciones existentes", () => {
    const first = applyConversion(main(), [origin("o1", { quantityOnHand: 3 })], [{ productId: "o1", color: "Dorado", size: "7" }], now);
    const second = applyConversion(first.main, [origin("o2", { sku: "SOL-X-o2", quantityOnHand: 4 })], [{ productId: "o2", color: "Dorado", size: "7" }], now);
    const talla7 = second.main.variants!.find((v) => v.id === "v_dorado")!.sizes!.find((s) => s.size === "7")!;
    expect(talla7.quantityOnHand).toBe(7);
  });

  it("un origen ya fusionado se rechaza (no se mueve inventario dos veces)", () => {
    const merged = origin("om", { mergedInto: { productId: "p_main", variantId: "v_dorado", sizeId: "x", at: now }, status: "archived" } as Partial<Product>);
    const preview = buildConversionPreview(main(), [merged], [{ productId: "om", color: "Dorado", size: "7" }], noPending);
    expect(preview.canConvert).toBe(false);
    expect(preview.blockers.some((reason) => /ya fue fusionada/.test(reason))).toBe(true);
  });
});

// ── Revisión de código independiente, 23-nov ────────────────────────────────
describe("#461 conversión — revisión de código 23-nov", () => {
  const withTalla7 = (): Product => {
    const design = main();
    design.variants![0].sizes = [
      design.variants![0].sizes![0],
      { id: "s7", size: "7", skuSuffix: "7", sku: "SOL-D-7", cost: 400, quantityOnHand: 2, createdAt: "", updatedAt: "" },
    ];
    return design;
  };
  const map = [{ productId: "o1", color: "Dorado", size: "7" }];

  it("unificar sobre una talla EXISTENTE pondera el costo: $400 × 2 + $450 × 3 → $430 con 5 piezas, y la vista previa lo dice", () => {
    const o1 = origin("o1", { cost: 450, quantityOnHand: 3, prices: { t_retail: 1400 } });
    const preview: ConversionPreview = buildConversionPreview(withTalla7(), [o1], map, noPending);
    expect(preview.canConvert).toBe(true);
    expect(preview.rows[0]).toMatchObject({ combinationAfter: 3, combinationTotalAfter: 5, combinationCostAfter: 430 });
    const talla7 = applyConversion(withTalla7(), [o1], map, now).main.variants![0].sizes!.find((s) => s.id === "s7")!;
    expect(talla7.quantityOnHand).toBe(5);
    expect(talla7.cost).toBeCloseTo(430, 6); // antes: 400, el costo del origen se descartaba en silencio
  });

  it("si el origen no trae costo, la talla conserva el suyo; si la talla no lo tenía, toma el del origen", () => {
    const unknownOrigin = applyConversion(withTalla7(), [origin("o1", { cost: undefined, quantityOnHand: 3, prices: { t_retail: 1400 } })], map, now)
      .main.variants![0].sizes!.find((s) => s.id === "s7")!;
    expect(unknownOrigin.cost).toBe(400);
    const blankTalla = withTalla7();
    blankTalla.variants![0].sizes![1].cost = undefined;
    const filled = applyConversion(blankTalla, [origin("o1", { cost: 450, quantityOnHand: 3, prices: { t_retail: 1400 } })], map, now)
      .main.variants![0].sizes!.find((s) => s.id === "s7")!;
    expect(filled.cost).toBe(450);
  });

  it("un origen con precio único hacia un diseño que vende por niveles detiene (y al revés): no se inventan ni se pierden tarifas", () => {
    const singlePriceOrigin = origin("o1", { prices: undefined, price: 450, quantityOnHand: 3 });
    const toNewColor = buildConversionPreview(main(), [singlePriceOrigin], [{ productId: "o1", color: "Rosa", size: "6" }], noPending);
    expect(toNewColor.canConvert).toBe(false);
    expect(toNewColor.blockers.join(" ")).toMatch(/no tiene precios por nivel/);
    const tieredOrigin = origin("o1", { prices: { t_retail: 450 } });
    const singlePriceDesign = main({ prices: undefined, price: 1400, variants: main().variants!.map((v) => ({ ...v, prices: undefined })) });
    const toSingle = buildConversionPreview(singlePriceDesign, [tieredOrigin], [{ productId: "o1", color: "Rosa", size: "6" }], noPending);
    expect(toSingle.canConvert).toBe(false);
    expect(toSingle.blockers.join(" ")).toMatch(/precios por nivel/);
  });

  it("la vista previa lleva la foto (del color existente, o de la ficha origen si el color es nuevo) y cuenta las piezas «sin talla» del diseño", () => {
    const o1 = origin("o1", { prices: { t_retail: 1400 }, quantityOnHand: 3 });
    const existing = buildConversionPreview(withTalla7(), [o1], map, noPending);
    expect(existing.rows[0]).toMatchObject({ photoUrl: "https://x.test/o1.jpg", colorPhotoUrl: null, colorIsNew: false });
    const newColor = buildConversionPreview(withTalla7(), [o1], [{ productId: "o1", color: "Rosa", size: "6" }], noPending);
    expect(newColor.rows[0]).toMatchObject({ colorIsNew: true });
    // El diseño tiene 2 piezas «sin talla» en su color con tallas: no se tocan, pero el antes/después las cuenta.
    const withLoose = withTalla7();
    withLoose.variants![0].quantityOnHand = 2;
    const preview = buildConversionPreview(withLoose, [o1], map, noPending);
    expect(preview.mainPhysical).toEqual({ before: 9, after: 9 }); // 2 + 2 (talla 7) + 2 sin talla + 3 del origen
    expect(preview.unassignedInMain).toBe(2);
  });

  it("la clave del color NUEVO que crearía la conversión no puede repetir una clave del diseño ni de la tienda", () => {
    // «Plata» sugiere sufijo P: chocaría con la clave SOL-P del color Plateado del diseño.
    const clash = buildConversionPreview(main(), [origin("o1", { prices: { t_retail: 1400 } })], [{ productId: "o1", color: "Plata", size: "6" }], noPending);
    expect(clash.canConvert).toBe(false);
    expect(clash.blockers.join(" ")).toMatch(/SOL-P que tomaría el color nuevo.*ya la usa/);
    // Libre dentro del diseño pero tomada por otra ficha de la tienda.
    const context = { ...noPending, products: [
      { id: "other", storeId: "s1", sku: "OTRO", variants: [{ id: "v", color: "Rosa", sku: "SOL-R", createdAt: "", updatedAt: "" }] },
    ] as unknown as Product[] };
    const storeClash = buildConversionPreview(main(), [origin("o1", { prices: { t_retail: 1400 } })], [{ productId: "o1", color: "Rosa", size: "6" }], context);
    expect(storeClash.canConvert).toBe(false);
    expect(storeClash.blockers.join(" ")).toMatch(/SOL-R que tomaría el color nuevo.*ya la usa/);
  });

  it("detiene dos orígenes con tarifas distintas que acabarían en colores del mismo nombre", () => {
    const first = origin("o1", { prices: { t_retail: 1350 } });
    const second = origin("o2", { prices: { t_retail: 1200 } });
    const preview = buildConversionPreview(main(), [first, second], [
      { productId: "o1", color: "Rosa", size: "6" },
      { productId: "o2", color: "Rosa", size: "8" },
    ], noPending);
    expect(preview.canConvert).toBe(false);
    expect(preview.blockers.join(" ")).toMatch(/color Rosa.*Anillo Sol o1.*Anillo Sol o2.*precios/i);
  });

  it("bloquea si el origen todavía tiene mercancía activa en un punto de venta", () => {
    const entry = {
      id: "entry-active", storeId: "s1", pointId: "punto-1", productId: "o1", productName: "Anillo Sol o1",
      quantity: 3, consumedQty: 1,
    } as PointEntry;
    const preview = buildConversionPreview(main(), [origin("o1")], [
      { productId: "o1", color: "Rosa", size: "7" },
    ], { ...noPending, pointEntries: [entry] });
    expect(preview.canConvert).toBe(false);
    expect(preview.blockers.join(" ")).toMatch(/Anillo Sol o1 conserva 2 piezas en un punto de venta/i);
  });
});
