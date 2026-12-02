import { describe, expect, it } from "vitest";
import { reconcileCollections } from "./collectionReconciliation";
import type { ProfitDistributionDoc } from "./profitDistribution";

// #631 — la conciliación por medio contrasta lo registrado con lo observado
// por Fer (agregado por medio). Una diferencia queda pendiente: nunca se
// clasifica como efectivo ni crea movimientos ficticios.

const distribution = (id: string): ProfitDistributionDoc => ({
  id,
  intentId: `i_${id}`,
  storeId: "s1",
  period: "2026-10",
  closeId: "s1__2026-10__v1",
  authorizedAmountCents: 150000,
  split: { ferCents: 75000, oliviaCents: 75000 } as ProfitDistributionDoc["split"],
  status: "authorized",
  authorizedByUid: "u_owner",
  authorizedAt: "2026-11-05T10:00:00.000Z",
  createdBy: "u_owner",
  createdAt: "2026-11-05T10:00:00.000Z",
});

describe("reconcileCollections (#631)", () => {
  it("registrado vs observado por medio: cuadra, diferencia pendiente y sin cotejar", () => {
    const result = reconcileCollections({
      registered: { cashCents: 30000, transferCents: 60000, undatedCents: 0 },
      observed: { cashCents: 30000, transferCents: 52000 },
    });
    const efectivo = result.media.find((row) => row.medium === "cash")!;
    const transfer = result.media.find((row) => row.medium === "transfer")!;
    expect(efectivo.status).toBe("cuadra");
    expect(efectivo.differenceCents).toBe(0);
    expect(transfer.status).toBe("diferencia_pendiente");
    expect(transfer.differenceCents).toBe(-8000);
    expect(result.notes.some((note) => note.includes("diferencias pendientes"))).toBe(true);
  });

  it("sin importe observado el medio queda «sin cotejar» — nunca diferencia falsa de cero", () => {
    const result = reconcileCollections({
      registered: { cashCents: 30000, transferCents: 60000, undatedCents: 0 },
    });
    expect(result.media.every((row) => row.status === "sin_cotejar")).toBe(true);
    expect(result.media.every((row) => row.differenceCents === null)).toBe(true);
  });

  it("los cobros «Fecha por confirmar» quedan visibles fuera del cotejo", () => {
    const result = reconcileCollections({
      registered: { cashCents: 0, transferCents: 0, undatedCents: 17000 },
    });
    expect(result.undatedCents).toBe(17000);
    expect(result.notes.some((note) => note.includes("Fecha por confirmar"))).toBe(true);
  });

  it("los cargos personales de la tarjeta suman aparte, con motivo y responsable", () => {
    const result = reconcileCollections({
      registered: { cashCents: 0, transferCents: 0, undatedCents: 0 },
      personalCardCharges: [
        { id: "pc1", date: "2026-11-10", amountCents: 45000, motive: "Compra personal", confirmedBy: "u_owner", confirmedAt: "2026-12-01T10:00:00.000Z" },
      ],
    });
    expect(result.personalCardChargesCents).toBe(45000);
    expect(result.notes.some((note) => note.includes("fuera de los gastos de tienda"))).toBe(true);
  });

  it("las transferencias de reparto previo enlazan su reparto y no son gasto ni venta", () => {
    const result = reconcileCollections({
      registered: { cashCents: 0, transferCents: 0, undatedCents: 0 },
      priorDistributionTransfers: [
        { id: "tr1", date: "2026-11-08", amountCents: 150000, medium: "transfer", distributionId: "dist_oct", confirmedBy: "u_owner", confirmedAt: "2026-12-01T10:00:00.000Z" },
      ],
      distributions: [distribution("dist_oct")],
    });
    expect(result.priorDistributionTransfers).toHaveLength(1);
    expect(result.unresolvedDistributionLinks).toHaveLength(0);
    expect(result.notes.some((note) => note.includes("no son gasto ni venta"))).toBe(true);
  });

  it("un enlace a reparto inexistente queda marcado para revisión", () => {
    const result = reconcileCollections({
      registered: { cashCents: 0, transferCents: 0, undatedCents: 0 },
      priorDistributionTransfers: [
        { id: "tr2", date: "2026-11-08", amountCents: 50000, medium: "transfer", distributionId: "dist_missing", confirmedBy: "u_owner", confirmedAt: "2026-12-01T10:00:00.000Z" },
      ],
      distributions: [distribution("dist_oct")],
    });
    expect(result.unresolvedDistributionLinks).toEqual(["tr2"]);
  });
});

describe("reconcileCollections — atribución y desglose (#631 r2, hallazgos Testing)", () => {
  const transfer = (id: string, amountCents: number, distributionId?: string) => ({
    id, date: "2026-11-08", amountCents, medium: "transfer" as const,
    ...(distributionId ? { distributionId } : {}),
    confirmedBy: "u_owner", confirmedAt: "2026-12-01T10:00:00.000Z",
  });

  it("la diferencia de transferencia cubierta por repartos previos ENLAZADOS queda conciliada por atribución, no como cobro del periodo", () => {
    const result = reconcileCollections({
      registered: { cashCents: 30000, transferCents: 60000, undatedCents: 0 },
      observed: { cashCents: 30000, transferCents: 260000 },
      priorDistributionTransfers: [transfer("tr1", 150000, "dist_oct"), transfer("tr2", 50000, "dist_oct2")],
      distributions: [distribution("dist_oct"), distribution("dist_oct2")],
    });
    const transferRow = result.media.find((row) => row.medium === "transfer")!;
    expect(transferRow.status).toBe("cuadra");
    expect(transferRow.attributedCents).toBe(200000);
    expect(result.attributedPeriods).toEqual(["2026-10"]);
    expect(result.notes.some((note) => note.includes("atribuida") && note.includes("2026-10"))).toBe(true);
  });

  it("transferencias que enlazadas al mismo reparto superan su importe autorizado NO concilian: duplicaría el pago", () => {
    const octubre = { ...distribution("dist_oct"), authorizedAmountCents: 150000 };
    const result = reconcileCollections({
      registered: { cashCents: 0, transferCents: 60000, undatedCents: 0 },
      observed: { cashCents: 0, transferCents: 260000 },
      priorDistributionTransfers: [transfer("tr1", 150000, "dist_oct"), transfer("tr3", 100000, "dist_oct")],
      distributions: [octubre],
    });
    const transferRow = result.media.find((row) => row.medium === "transfer")!;
    expect(transferRow.status).toBe("diferencia_pendiente");
    expect(transferRow.attributedCents).toBe(0);
    expect(result.overattributedDistributionLinks.sort()).toEqual(["tr1", "tr3"]);
    expect(result.notes.some((note) => note.includes("más que el reparto"))).toBe(true);
  });

  it("la atribución nunca silencia una diferencia mayor: el resto queda pendiente", () => {
    const result = reconcileCollections({
      registered: { cashCents: 0, transferCents: 60000, undatedCents: 0 },
      observed: { cashCents: 0, transferCents: 400000 },
      priorDistributionTransfers: [transfer("tr1", 150000, "dist_oct")],
      distributions: [distribution("dist_oct")],
    });
    const transferRow = result.media.find((row) => row.medium === "transfer")!;
    expect(transferRow.status).toBe("diferencia_pendiente");
    expect(transferRow.differenceCents).toBe(340000);
    expect(transferRow.attributedCents).toBe(150000);
  });

  it("los ajustes correctivos sin medio explican su parte del total registrado", () => {
    const result = reconcileCollections({
      registered: { cashCents: 30000, transferCents: 60000, undatedCents: 0, adjustmentsCents: -15000 },
      observed: { cashCents: 30000, transferCents: 60000 },
    });
    expect(result.registered.adjustmentsCents).toBe(-15000);
    expect(result.notes.some((note) => note.includes("ajustes correctivos"))).toBe(true);
  });
});
