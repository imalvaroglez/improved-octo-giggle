import { describe, expect, it } from "vitest";
import type { Order, Product } from "../types";
import {
  buildFirstSurtidoFromOrder,
  consumeFromEntries,
  corteUndoImpediments,
  oldestRemainingDate,
  orderConversionImpediments,
  planCorte,
  pointSummaries,
  pointValuation,
  stockTooLarge,
  withdrawTooLarge,
} from "./pointOfSale";

// #524 — primer corte verificable: modelo y reglas del primer surtido
// ("Usar como surtido inicial" desde un pedido confirmado). Dinero en centavos.

const NOW = "2026-11-21T12:00:00.000Z";

function product(overrides: Partial<Product> = {}): Product {
  return {
    id: "p1",
    storeId: "s1",
    name: "Perfume Chanel Chance 100 ml",
    category: "perfume",
    isPublic: true,
    quantityOnHand: 10,
    cost: 400,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function variantProduct(): Product {
  return product({
    id: "p2",
    name: "Cartera de piel",
    variants: [
      { id: "v-cafe", color: "Café", quantityOnHand: 4, createdAt: NOW, updatedAt: NOW },
      { id: "v-negra", color: "Negra", quantityOnHand: 2, createdAt: NOW, updatedAt: NOW },
    ],
  });
}

function confirmedOrder(overrides: Partial<Order> = {}): Order {
  return {
    id: "o1",
    storeId: "s1",
    customerId: "c1",
    items: [
      { productName: "Perfume Chanel Chance 100 ml", productId: "p1", quantity: 2, unitPrice: 950, subtotal: 1900, cost: 400 },
      {
        productName: "Cartera de piel",
        productId: "p2",
        variantId: "v-cafe",
        variantColor: "Café",
        quantity: 3,
        unitPrice: 680,
        subtotal: 2040,
        cost: 300,
      },
    ],
    deposit: 0,
    orderStatus: "confirmed",
    paymentStatus: "unpaid",
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  } as Order;
}

describe("orderConversionImpediments — «Usar como surtido inicial»", () => {
  it("acepta un pedido confirmado limpio con líneas identificables", () => {
    const check = orderConversionImpediments(confirmedOrder(), [product(), variantProduct()]);
    expect(check.canConvert).toBe(true);
    expect(check.reasons).toEqual([]);
    expect(check.lineIssues).toEqual([]);
  });

  it("bloquea la conversión si la fecha física o una entrega pertenece a un cierre autorizado", () => {
    const delivered = confirmedOrder({ deliveries: [{
      id: "d1", orderId: "o1", storeId: "s1", deliveredAt: "2026-10-31T23:30:00-06:00",
      recordedAt: NOW, by: "op", lines: [{ productId: "p1", quantity: 2 }, { productId: "p2", variantId: "v-cafe", quantity: 3 }],
    } as unknown as NonNullable<Order["deliveries"]>[number]] });
    const physicalDateClosed = orderConversionImpediments(confirmedOrder(), [product(), variantProduct()], {
      physicalDate: "2026-10-20", sealedPeriods: new Set(["2026-10"]),
    });
    const deliveryClosed = orderConversionImpediments(delivered, [product(), variantProduct()], {
      physicalDate: "2026-11-02", sealedPeriods: new Set(["2026-10"]), piecesStayedAtPoint: true,
    });
    expect(physicalDateClosed.canConvert).toBe(false);
    expect(physicalDateClosed.reasons.join(" ")).toContain("cerrado y autorizado");
    expect(deliveryClosed.canConvert).toBe(false);
    expect(deliveryClosed.reasons.join(" ")).toContain("cerrado y autorizado");
  });

  it("rechaza pedidos que no están confirmados (ni entregados, #568)", () => {
    // «delivered» salió de esta lista el 28-nov: con registro completo y la
    // confirmación de Fer sí puede ser el surtido inicial (pruebas #568).
    for (const orderStatus of ["preparing", "ready", "asked", "quoted", "cancelled"] as const) {
      const check = orderConversionImpediments(confirmedOrder({ orderStatus }), [product(), variantProduct()]);
      expect(check.canConvert).toBe(false);
      expect(check.reasons.join(" ")).toContain("confirmado");
    }
  });

  it("rechaza pedidos con anticipo, cobros o crédito aplicado", () => {
    const withDeposit = orderConversionImpediments(confirmedOrder({ deposit: 200 }), [product(), variantProduct()]);
    expect(withDeposit.canConvert).toBe(false);
    expect(withDeposit.reasons.join(" ")).toContain("anticipo");

    const withPayment = orderConversionImpediments(confirmedOrder({ paymentsReceivedCents: 20000 }), [product(), variantProduct()]);
    expect(withPayment.canConvert).toBe(false);
    expect(withPayment.reasons.join(" ")).toContain("cobro");

    const withCredit = orderConversionImpediments(confirmedOrder({ creditAppliedCents: 5000 }), [product(), variantProduct()]);
    expect(withCredit.canConvert).toBe(false);
    expect(withCredit.reasons.join(" ")).toContain("crédito");

    const netZeroHistory = orderConversionImpediments(confirmedOrder({
      paymentsReceivedCents: 0, paymentsRevision: 2,
    }), [product(), variantProduct()]);
    expect(netZeroHistory.canConvert).toBe(false);
    expect(netZeroHistory.reasons.join(" ")).toContain("cobros registrados");
  });

  it("#568: entrega completa habilita la conversión; parcial la explica y bloquea", () => {
    // Escenario del PO: TODAS las piezas del pedido quedaron en el punto.
    const fullyDelivered = orderConversionImpediments(
      confirmedOrder({
        deliveries: [
          {
            id: "d1",
            orderId: "o1",
            storeId: "s1",
            deliveredAt: "2026-11-20",
            recordedAt: NOW,
            by: "op",
            lines: [
              { productId: "p1", quantity: 2 },
              { productId: "p2", variantId: "v-cafe", quantity: 3 },
            ],
          } as unknown as NonNullable<Order["deliveries"]>[number],
        ],
      }),
      [product(), variantProduct()],
      { piecesStayedAtPoint: true }
    );
    expect(fullyDelivered.canConvert).toBe(true);

    // Sin entregas registradas sigue siendo el caso puro de #524: la
    // confirmación explícita NO se exige (su recorrido se conserva intacto).
    expect(orderConversionImpediments(confirmedOrder(), [product(), variantProduct()]).canConvert).toBe(true);

    // Entrega parcial: las piezas pendientes quedarían varadas (#563).
    const partial = orderConversionImpediments(
      confirmedOrder({
        deliveries: [
          {
            id: "d1",
            orderId: "o1",
            storeId: "s1",
            deliveredAt: "2026-11-20",
            recordedAt: NOW,
            by: "op",
            lines: [{ productId: "p1", quantity: 1 }],
          } as unknown as NonNullable<Order["deliveries"]>[number],
        ],
      }),
      [product(), variantProduct()]
    );
    expect(partial.canConvert).toBe(false);
    expect(partial.reasons.join(" ")).toContain("4 piezas por registrar su entrega");
    expect(partial.reasons.join(" ")).toContain("pendiente de Producto");

    const withIncident = orderConversionImpediments(
      confirmedOrder({ incidents: [{ id: "i1", orderId: "o1", events: [] } as unknown as NonNullable<Order["incidents"]>[number]] }),
      [product(), variantProduct()]
    );
    expect(withIncident.canConvert).toBe(false);
    expect(withIncident.reasons.join(" ")).toContain("incidencia");
  });

  it("#568 (contrato 28-nov): un pedido «Entregado» con registro completo es elegible con la confirmación de Fer", () => {
    // El flujo real de Pedidos: al registrar la última pieza el pedido pasa a
    // «Entregado» en la misma operación — y aun así puede ser el surtido
    // inicial cuando Fer confirma que las piezas quedaron en el punto.
    const deliveredLedger = [
      {
        id: "d1",
        orderId: "o1",
        storeId: "s1",
        deliveredAt: "2026-11-20",
        recordedAt: NOW,
        by: "op",
        lines: [
          { productId: "p1", quantity: 2 },
          { productId: "p2", variantId: "v-cafe", quantity: 3 },
        ],
      } as unknown as NonNullable<Order["deliveries"]>[number],
    ];

    const delivered = orderConversionImpediments(
      confirmedOrder({ orderStatus: "delivered", deliveries: deliveredLedger }),
      [product(), variantProduct()],
      { piecesStayedAtPoint: true }
    );
    expect(delivered.canConvert).toBe(true);

    // Confirmado con registro completo: exige la MISMA confirmación (PO).
    const confirmedLedger = orderConversionImpediments(
      confirmedOrder({ deliveries: deliveredLedger }),
      [product(), variantProduct()],
      { piecesStayedAtPoint: true }
    );
    expect(confirmedLedger.canConvert).toBe(true);
  });

  it("#568 (contrato 28-nov): sin la confirmación explícita el guardado rechaza — no basta el estado", () => {
    const deliveredLedger = [
      {
        id: "d1",
        orderId: "o1",
        storeId: "s1",
        deliveredAt: "2026-11-20",
        recordedAt: NOW,
        by: "op",
        lines: [
          { productId: "p1", quantity: 2 },
          { productId: "p2", variantId: "v-cafe", quantity: 3 },
        ],
      } as unknown as NonNullable<Order["deliveries"]>[number],
    ];

    // «Entregado» sin confirmar: el estado y las piezas entregadas por sí
    // solos NO acreditan el destino de la mercancía.
    for (const orderStatus of ["delivered", "confirmed"] as const) {
      const check = orderConversionImpediments(
        confirmedOrder({ orderStatus, deliveries: deliveredLedger }),
        [product(), variantProduct()]
      );
      expect(check.canConvert).toBe(false);
      expect(check.reasons.join(" ")).toContain("Confirma que todas las piezas quedaron en este punto");
    }

    // Un pedido «Entregado» con piezas pendientes no existe en el flujo real
    // (el estado sólo pasa con el registro completo), pero el modelo sigue
    // explicando las piezas varadas si los datos llegaran así.
    const partialDelivered = orderConversionImpediments(
      confirmedOrder({
        orderStatus: "delivered",
        deliveries: [
          { ...deliveredLedger[0], lines: [{ productId: "p1", quantity: 1 }] } as unknown as NonNullable<
            Order["deliveries"]
          >[number],
        ],
      }),
      [product(), variantProduct()],
      { piecesStayedAtPoint: true }
    );
    expect(partialDelivered.canConvert).toBe(false);
    expect(partialDelivered.reasons.join(" ")).toContain("4 piezas por registrar su entrega");
  });

  it("#568 (dictamen QA): «Entregado» sin registro también exige confirmar el destino", () => {
    const order = confirmedOrder({ orderStatus: "delivered" });
    const withoutConfirmation = orderConversionImpediments(order, [product(), variantProduct()]);
    expect(withoutConfirmation.canConvert).toBe(false);
    expect(withoutConfirmation.reasons.join(" ")).toContain("Confirma que todas las piezas quedaron en este punto");

    const confirmed = orderConversionImpediments(order, [product(), variantProduct()], { piecesStayedAtPoint: true });
    expect(confirmed.canConvert).toBe(true);
  });

  it("rechaza un pedido ya convertido (solo una vez)", () => {
    const check = orderConversionImpediments(confirmedOrder({ convertedToPointId: "pt1" }), [product(), variantProduct()]);
    expect(check.canConvert).toBe(false);
    expect(check.reasons.join(" ")).toContain("ya fue convertido");
  });

  it("identifica líneas sin producto o sin variante identificable", () => {
    const order = confirmedOrder({
      items: [
        { productName: "Regalo suelto", quantity: 1, unitPrice: 100, subtotal: 100 },
        { productName: "Cartera de piel", productId: "p2", quantity: 1, unitPrice: 680, subtotal: 680 },
        { productName: "Cartera de piel", productId: "p2", variantId: "v-fantasma", quantity: 1, unitPrice: 680, subtotal: 680 },
      ],
    });
    const check = orderConversionImpediments(order, [product(), variantProduct()]);
    expect(check.canConvert).toBe(false);
    expect(check.lineIssues).toHaveLength(3);
    expect(check.lineIssues[0].reason).toContain("producto");
    expect(check.lineIssues[1].reason).toContain("color");
    expect(check.lineIssues[2].reason).toContain("color");
  });

  it("detiene la conversión cuando la variante tiene existencias negativas", () => {
    const negative = variantProduct();
    negative.variants![0].quantityOnHand = -1;
    const check = orderConversionImpediments(confirmedOrder(), [product(), negative]);
    expect(check.canConvert).toBe(false);
    expect(check.lineIssues).toHaveLength(1);
    expect(check.lineIssues[0].reason).toContain("existencias");
    expect(check.lineIssues[0].productName).toBe("Cartera de piel");
  });

  it("detiene la conversión con una revisión desactualizada del pedido", () => {
    const check = orderConversionImpediments(confirmedOrder({ revision: 4 }), [product(), variantProduct()], {
      latestOrderRevision: 5,
    });
    expect(check.canConvert).toBe(false);
    expect(check.reasons.join(" ")).toContain("revisión");
  });
});

describe("buildFirstSurtidoFromOrder — entradas del primer surtido", () => {
  it("crea una entrada por producto, variante y precio con centavos exactos", () => {
    const entries = buildFirstSurtidoFromOrder(confirmedOrder(), [product(), variantProduct()], "2026-11-21");
    expect(entries).toHaveLength(2);

    const perfume = entries.find((e) => e.productId === "p1")!;
    expect(perfume.variantId).toBeUndefined();
    expect(perfume.quantity).toBe(2);
    expect(perfume.markedPriceCents).toBe(95000);
    expect(perfume.unitCostCents).toBe(40000);
    expect(perfume.entryDate).toBe("2026-11-21");
    expect(perfume.originOrderId).toBe("o1");
    expect(perfume.productName).toBe("Perfume Chanel Chance 100 ml");

    const cartera = entries.find((e) => e.productId === "p2")!;
    expect(cartera.variantId).toBe("v-cafe");
    expect(cartera.variantColor).toBe("Café");
    expect(cartera.quantity).toBe(3);
    expect(cartera.markedPriceCents).toBe(68000);
    expect(cartera.unitCostCents).toBe(30000);
  });

  it("fusiona líneas idénticas en precio y separa precios distintos", () => {
    const order = confirmedOrder({
      items: [
        { productName: "Perfume Chanel Chance 100 ml", productId: "p1", quantity: 2, unitPrice: 950, subtotal: 1900, cost: 400 },
        { productName: "Perfume Chanel Chance 100 ml", productId: "p1", quantity: 1, unitPrice: 950, subtotal: 950, cost: 400 },
        { productName: "Perfume Chanel Chance 100 ml", productId: "p1", quantity: 1, unitPrice: 900.5, subtotal: 900.5, cost: 400 },
      ],
    });
    const entries = buildFirstSurtidoFromOrder(order, [product()], "2026-11-21");
    expect(entries).toHaveLength(2);
    const same = entries.find((e) => e.markedPriceCents === 95000)!;
    expect(same.quantity).toBe(3);
    const other = entries.find((e) => e.markedPriceCents === 90050)!;
    expect(other.quantity).toBe(1);
  });

  it("deja el costo pendiente cuando la línea no trae evidencia de costo", () => {
    const order = confirmedOrder({
      items: [{ productName: "Perfume Chanel Chance 100 ml", productId: "p1", quantity: 1, unitPrice: 950, subtotal: 950 }],
    });
    const entries = buildFirstSurtidoFromOrder(order, [product()], "2026-11-21");
    expect(entries[0].unitCostCents).toBeUndefined();
  });
});

describe("consumeFromEntries — FIFO por entrada más antigua", () => {
  const base = [
    { id: "e1", entryDate: "2026-11-01", createdAt: "2026-11-01T10:00:00.000Z", quantity: 5, consumedQty: 0, markedPriceCents: 10000 },
    { id: "e2", entryDate: "2026-11-10", createdAt: "2026-11-10T10:00:00.000Z", quantity: 5, consumedQty: 0, markedPriceCents: 10000 },
    { id: "e3", entryDate: "2026-11-10", createdAt: "2026-11-10T09:00:00.000Z", quantity: 5, consumedQty: 0, markedPriceCents: 10000 },
  ];

  it("consume primero la entrada más antigua y reparte entre entradas", () => {
    const result = consumeFromEntries(base, 7);
    expect(result.allocations).toEqual([
      { entryId: "e1", quantity: 5 },
      { entryId: "e3", quantity: 2 },
    ]);
    expect(result.shortUnits).toBe(0);
  });

  it("desempata por createdAt cuando la fecha física coincide", () => {
    // e3 (09:00) ya quedó antes que e2 (10:00) en la prueba anterior.
    const result = consumeFromEntries(base, 11);
    expect(result.allocations).toEqual([
      { entryId: "e1", quantity: 5 },
      { entryId: "e3", quantity: 5 },
      { entryId: "e2", quantity: 1 },
    ]);
  });

  it("respeta las piezas ya consumidas", () => {
    const result = consumeFromEntries(
      [
        { ...base[0], consumedQty: 4 },
        base[1],
        base[2],
      ],
      3
    );
    expect(result.allocations).toEqual([
      { entryId: "e1", quantity: 1 },
      { entryId: "e3", quantity: 2 },
    ]);
  });

  it("cuando hay varios precios marcados, consume solo las del precio elegido", () => {
    const mixed = [
      { id: "old-100", entryDate: "2026-11-01", createdAt: "2026-11-01T10:00:00.000Z", quantity: 3, consumedQty: 0, markedPriceCents: 10000 },
      { id: "old-120", entryDate: "2026-11-02", createdAt: "2026-11-02T10:00:00.000Z", quantity: 4, consumedQty: 0, markedPriceCents: 12000 },
    ];
    const result = consumeFromEntries(mixed, 2, { priceCents: 12000 });
    expect(result.allocations).toEqual([{ entryId: "old-120", quantity: 2 }]);
  });

  it("reporta faltante cuando no alcanzan las piezas disponibles", () => {
    const result = consumeFromEntries(base.slice(0, 1), 8);
    expect(result.allocations).toEqual([{ entryId: "e1", quantity: 5 }]);
    expect(result.shortUnits).toBe(3);
  });
});

describe("pointValuation — valor marcado, costo y pendientes", () => {
  it("suma unidades, valor al precio marcado y valor al costo", () => {
    const entries = [
      { quantity: 5, consumedQty: 2, markedPriceCents: 10000, unitCostCents: 5000 },
      { quantity: 4, consumedQty: 0, markedPriceCents: 12000, unitCostCents: 6000 },
    ];
    expect(pointValuation(entries)).toEqual({
      units: 7,
      markedValueCents: 78000,
      costValueCents: 39000,
      pendingCostUnits: 0,
      costComplete: true,
    });
  });

  it("deja incompleta la valoración cuando falta el costo de una entrada", () => {
    const entries = [
      { quantity: 5, consumedQty: 0, markedPriceCents: 10000, unitCostCents: 5000 },
      { quantity: 3, consumedQty: 0, markedPriceCents: 12000 },
    ];
    const valuation = pointValuation(entries);
    expect(valuation.units).toBe(8);
    expect(valuation.costValueCents).toBe(25000);
    expect(valuation.pendingCostUnits).toBe(3);
    expect(valuation.costComplete).toBe(false);
  });
});

describe("oldestRemainingDate — antigüedad estimada", () => {
  it("devuelve la fecha física de la entrada restante más antigua", () => {
    const entries = [
      { entryDate: "2026-11-01", quantity: 2, consumedQty: 2 },
      { entryDate: "2026-11-05", quantity: 1, consumedQty: 0 },
      { entryDate: "2026-11-10", quantity: 4, consumedQty: 1 },
    ];
    expect(oldestRemainingDate(entries)).toBe("2026-11-05");
  });

  it("devuelve null cuando no queda mercancía", () => {
    expect(oldestRemainingDate([{ entryDate: "2026-11-01", quantity: 2, consumedQty: 2 }])).toBeNull();
  });
});

describe("pointSummaries (#524 corte UI): piezas y valoración por punto", () => {
  const entry = (pointId: string, over: Partial<Parameters<typeof pointSummaries>[0][number]> = {}) =>
    ({
      id: `e-${pointId}-${Math.random()}`,
      pointId,
      entryDate: "2026-11-01",
      quantity: 5,
      consumedQty: 2,
      markedPriceCents: 10000,
      unitCostCents: 5000,
      ...over,
    }) as Parameters<typeof pointSummaries>[0][number];

  it("agrupa por punto: unidades restantes, valor marcado, costo y antigüedad", () => {
    const summaries = pointSummaries([
      entry("pt1"),
      entry("pt1", { entryDate: "2026-11-10", quantity: 4, consumedQty: 0, markedPriceCents: 12000, unitCostCents: 6000 }),
      entry("pt2", { quantity: 3, consumedQty: 0, markedPriceCents: 8000, unitCostCents: undefined }),
    ]);
    expect(summaries.get("pt1")).toEqual({
      units: 7,
      markedValueCents: 78000,
      costValueCents: 39000,
      pendingCostUnits: 0,
      oldestEntryDate: "2026-11-01",
    });
    expect(summaries.get("pt2")?.units).toBe(3);
    expect(summaries.get("pt2")?.pendingCostUnits).toBe(3);
    expect(summaries.get("pt2")?.costValueCents).toBe(0);
  });

  it("un punto sin entradas no aparece (la ficha vacía se detecta aparte)", () => {
    expect(pointSummaries([]).size).toBe(0);
  });
});

describe("planCorte (#524): venta, bajas, comisión y resultado con centavos exactos", () => {
  const NOW = "2026-11-21T12:00:00.000Z";
  // El ejemplo de la issue: 10 piezas a $100 (costo $50), comisión 20%,
  // vender 5 y perder 1.
  const entries = [
    { id: "e1", pointId: "pt1", productId: "p1", productName: "Reloj", entryDate: "2026-11-01", quantity: 10, consumedQty: 0, markedPriceCents: 10000, unitCostCents: 5000, createdAt: NOW },
  ];

  it("el ejemplo de la issue: quedan 4, $500 vendidos, $100 comisión, $250 costo, $50 pérdida, $400 por cobrar, $100 resultado", () => {
    const plan = planCorte(
      entries,
      [{ productId: "p1", markedPriceCents: 10000, soldQty: 5 }],
      [{ productId: "p1", markedPriceCents: 10000, qty: 1, reason: "Dañada en mostrador" }],
      0.2
    );
    expect(plan.errors).toEqual([]);
    expect(plan.saleAllocations).toEqual([{ lineIndex: 0, allocations: [{ entryId: "e1", quantity: 5 }] }]);
    expect(plan.writeOffAllocations).toEqual([{ lineIndex: 0, allocations: [{ entryId: "e1", quantity: 1 }] }]);
    expect(plan.totals).toEqual({
      grossSaleCents: 50000,
      commissionCents: 10000,
      netCents: 40000,
      soldCostCents: 25000,
      pendingCostUnits: 0,
      writeOffCostCents: 5000,
      writeOffPendingUnits: 0,
      resultCents: 10000,
      remainingUnits: 4,
    });
  });

  it("las ventas se aplican antes que las bajas y ambas dejan constancia de las entradas consumidas", () => {
    const two = [
      { ...entries[0], id: "e1", entryDate: "2026-11-01", quantity: 3 },
      { ...entries[0], id: "e2", entryDate: "2026-11-10", quantity: 3 },
    ];
    const plan = planCorte(
      two,
      [{ productId: "p1", markedPriceCents: 10000, soldQty: 2 }],
      [{ productId: "p1", markedPriceCents: 10000, qty: 2, reason: "Robo" }],
      0.2
    );
    // Venta: FIFO consume la más antigua (e1). Baja: lo restante, también la
    // más antigua disponible (1 de e1 + 1 de e2).
    expect(plan.saleAllocations[0].allocations).toEqual([{ entryId: "e1", quantity: 2 }]);
    expect(plan.writeOffAllocations[0].allocations).toEqual([
      { entryId: "e1", quantity: 1 },
      { entryId: "e2", quantity: 1 },
    ]);
    expect(plan.totals.remainingUnits).toBe(2);
  });

  it("con varios precios marcados, la venta consume las entradas del precio elegido y la baja la más antigua restante", () => {
    const mixed = [
      { ...entries[0], id: "e-old-100", entryDate: "2026-11-01", quantity: 3, markedPriceCents: 10000 },
      { ...entries[0], id: "e-old-120", entryDate: "2026-11-02", quantity: 4, markedPriceCents: 12000 },
    ];
    const plan = planCorte(
      mixed,
      [{ productId: "p1", markedPriceCents: 12000, soldQty: 2 }],
      [{ productId: "p1", markedPriceCents: 10000, qty: 1, reason: "Perdida" }],
      0.2
    );
    expect(plan.saleAllocations[0].allocations).toEqual([{ entryId: "e-old-120", quantity: 2 }]);
    expect(plan.writeOffAllocations[0].allocations).toEqual([{ entryId: "e-old-100", quantity: 1 }]);
    expect(plan.totals.grossSaleCents).toBe(24000);
  });

  it("costo faltante: la pérdida queda pendiente y el resultado incompleto, nunca inventado", () => {
    const noCost = [{ ...entries[0], id: "e1", unitCostCents: undefined }];
    const plan = planCorte(noCost, [{ productId: "p1", markedPriceCents: 10000, soldQty: 1 }], [], 0.2);
    expect(plan.totals.soldCostCents).toBeNull();
    expect(plan.totals.resultCents).toBeNull();
    expect(plan.totals.pendingCostUnits).toBe(1);
    expect(plan.totals.grossSaleCents).toBe(10000);
    expect(plan.totals.netCents).toBe(8000);
  });

  it("stock insuficiente: error con la línea exacta y el plan no marca consumos parciales", () => {
    const plan = planCorte(entries, [{ productId: "p1", markedPriceCents: 10000, soldQty: 11 }], [], 0.2);
    expect(plan.errors).toHaveLength(1);
    expect(plan.errors[0]).toContain("11");
    expect(plan.saleAllocations).toEqual([]);
  });

  it("rechaza cantidades fraccionarias sin calcular importes ni consumos parciales", () => {
    const sale = planCorte(entries, [{ productId: "p1", markedPriceCents: 10000, soldQty: 1.5 }], [], 0.2);
    expect(sale.errors.join(" ")).toMatch(/cantidad vendida.*entera/i);
    expect(sale.saleAllocations).toEqual([]);
    expect(sale.totals.grossSaleCents).toBe(0);
    expect(sale.totals.netCents).toBe(0);
    expect(sale.totals.soldCostCents).toBe(0);

    const writeOff = planCorte(entries, [], [{ productId: "p1", markedPriceCents: 10000, qty: 1.5, reason: "Prueba" }], 0.2);
    expect(writeOff.errors.join(" ")).toMatch(/cantidad.*entera/i);
    expect(writeOff.writeOffAllocations).toEqual([]);
    expect(writeOff.totals.writeOffCostCents).toBe(0);
    expect(writeOff.totals.remainingUnits).toBe(10);
  });

  it("la comisión se redondea UNA vez al centavo", () => {
    const odd = [{ ...entries[0], id: "e1", quantity: 3, markedPriceCents: 9999 }];
    const plan = planCorte(odd, [{ productId: "p1", markedPriceCents: 9999, soldQty: 3 }], [], 0.2);
    // 29997 × 0.2 = 5999.4 → 5999 (una sola vez).
    expect(plan.totals.commissionCents).toBe(5999);
    expect(plan.totals.netCents).toBe(23998);
  });
});

// #583 — corregir el último corte sin perder la captura: la elegibilidad
// compartida de anular/corregir (espejo cliente de la guarda transaccional
// de annulPointCut/correctPointCut — la ficha nunca ofrece lo que el
// servidor va a rechazar).
describe("corteUndoImpediments (#583): elegibilidad de anular o corregir", () => {
  const CORTE = {
    id: "corte_1",
    kind: "corte" as const,
    status: "pendiente_de_cobro" as const,
    confirmedAt: "2026-11-20T10:00:00.000Z",
    effectiveDate: "2026-11-20",
  };

  it("último corte sin cobro en mes abierto: sin impedimentos", () => {
    const check = corteUndoImpediments(CORTE, [CORTE], new Set());
    expect(check.canUndo).toBe(true);
    expect(check.reasons).toEqual([]);
  });

  it("corte cobrado: motivo comprobable", () => {
    const check = corteUndoImpediments({ ...CORTE, status: "cobrado" }, [{ ...CORTE, status: "cobrado" }], new Set());
    expect(check.canUndo).toBe(false);
    expect(check.reasons[0]).toMatch(/cobro registrado/i);
  });

  it("corte anulado: motivo comprobable (no se re-anula ni se corrige lo ya anulado)", () => {
    const check = corteUndoImpediments({ ...CORTE, status: "anulado" }, [{ ...CORTE, status: "anulado" }], new Set());
    expect(check.canUndo).toBe(false);
    expect(check.reasons[0]).toMatch(/anulado/i);
  });

  it("mes con cierre autorizado: dirige a la revisión de ajustes", () => {
    const check = corteUndoImpediments(CORTE, [CORTE], new Set(["2026-11"]));
    expect(check.canUndo).toBe(false);
    expect(check.reasons[0]).toMatch(/cierre autorizado/i);
    expect(check.reasons[0]).toMatch(/revisi[oó]n de ajustes/i);
  });

  it("un movimiento posterior limita la edición a reducir piezas", () => {
    const laterCorte = {
      id: "corte_2",
      kind: "corte" as const,
      status: "cobrado" as const,
      confirmedAt: "2026-11-21T10:00:00.000Z",
      effectiveDate: "2026-11-21",
    };
    const check = corteUndoImpediments(CORTE, [CORTE, laterCorte], new Set());
    expect(check.canUndo).toBe(true);
    expect(check.reductionOnly).toBe(true);
  });

  it("un cobro posterior de un corte ANTERIOR no bloquea (paridad con annulPointCut)", () => {
    const cobroAnterior = {
      id: "cobro_1",
      kind: "cobro" as const,
      corteId: "corte_0",
      confirmedAt: "2026-11-21T10:00:00.000Z",
    };
    const check = corteUndoImpediments(CORTE, [CORTE, cobroAnterior], new Set());
    expect(check.canUndo).toBe(true);
  });

  it("un cobro registrado del propio corte bloquea aunque el estado no lo refleje", () => {
    const cobroPropio = {
      id: "cobro_2",
      kind: "cobro" as const,
      corteId: "corte_1",
      confirmedAt: "2026-11-21T10:00:00.000Z",
    };
    const check = corteUndoImpediments(CORTE, [CORTE, cobroPropio], new Set());
    expect(check.canUndo).toBe(false);
    expect(check.reasons[0]).toMatch(/cobro registrado/i);
  });

  // #594: un reemplazo conserva el lugar del corte ORIGINAL en la secuencia
  // del punto, aunque su hora de confirmación sea la de la corrección.
  const original = { ...CORTE, status: "anulado" as const, replacedByCorteId: "corte_corr_1" };
  const correccion = {
    id: "corr_1", kind: "correccion" as const, corteId: "corte_1", newCorteId: "corte_corr_1",
    confirmedAt: "2026-11-22T10:00:00.000Z",
  };
  const reemplazo = { ...CORTE, id: "corte_corr_1", confirmedAt: "2026-11-22T10:00:00.000Z", replacesCorteId: "corte_1" };
  const cortePosterior = {
    id: "corte_2", kind: "corte" as const, status: "pendiente_de_cobro" as const,
    confirmedAt: "2026-11-21T10:00:00.000Z", effectiveDate: "2026-11-21",
  };

  it("un corte posterior al ORIGINAL también limita a reducir el reemplazo que salió de corregirlo", () => {
    const check = corteUndoImpediments(reemplazo, [original, cortePosterior, correccion, reemplazo], new Set());
    expect(check.canUndo).toBe(true);
    expect(check.reductionOnly).toBe(true);
  });

  it("los pasos de la propia corrección no cuentan como movimientos posteriores", () => {
    const check = corteUndoImpediments(reemplazo, [original, correccion, reemplazo], new Set());
    expect(check.canUndo).toBe(true);
    expect(check.reductionOnly).toBe(false);
  });

  it("una cadena de tres (A → R1 → R2) sigue en el lugar de A", () => {
    const primera = { ...reemplazo, id: "corte_corr_1", status: "anulado" as const, replacedByCorteId: "corte_corr_2" };
    const segunda = {
      ...reemplazo, id: "corte_corr_2", replacesCorteId: "corte_corr_1", confirmedAt: "2026-11-23T10:00:00.000Z",
    };
    const segundaCorreccion = {
      ...correccion, id: "corr_2", corteId: "corte_corr_1", newCorteId: "corte_corr_2", confirmedAt: "2026-11-23T10:00:00.000Z",
    };
    const operaciones = [original, primera, segunda, correccion, segundaCorreccion];
    expect(corteUndoImpediments(segunda, operaciones, new Set()).reductionOnly).toBe(false);
    expect(corteUndoImpediments(segunda, [...operaciones, cortePosterior], new Set()).reductionOnly).toBe(true);
  });
});

describe("#605 (H2): presupuesto de escrituras por transacción", () => {
  const NOW = "2026-12-01T12:00:00.000Z";
  const lots = (count: number) =>
    Array.from({ length: count }, (_, i) => ({
      id: `lot${i}`, pointId: "pt1", productId: "p1", productName: "Reloj",
      entryDate: "2026-11-01", quantity: 1, consumedQty: 0, markedPriceCents: 10000,
      unitCostCents: 5000, createdAt: NOW,
    }));

  it("un corte que toca 496 entregas cabe (496 + 4 fijas = 500 escrituras)", () => {
    const plan = planCorte(lots(496), [{ productId: "p1", markedPriceCents: 10000, soldQty: 496 }], [], 0.2);
    expect(plan.errors).toEqual([]);
  });

  it("un corte que toca 497 entregas se rechaza: Firestore admite 500 escrituras por transacción", () => {
    const plan = planCorte(lots(497), [{ productId: "p1", markedPriceCents: 10000, soldQty: 497 }], [], 0.2);
    expect(plan.errors[0]).toMatch(/497 entregas distintas.*496.*partes más pequeñas/);
  });

  it("un retiro de 249 productos con una entrada cada uno cabe (249 + 249 + 1 = 499)", () => {
    expect(withdrawTooLarge(249, 249)).toBe(false);
  });

  it("un retiro de 250 productos con una entrada cada uno no cabe (250 + 250 + 1 = 501)", () => {
    expect(withdrawTooLarge(250, 250)).toBe(true);
  });

  it("un surtido con 249 productos y 250 entregas cabe; agregar otro producto rebasa las 500 escrituras", () => {
    expect(stockTooLarge(249, 250)).toBe(false);
    expect(stockTooLarge(250, 250)).toBe(true);
  });
});
