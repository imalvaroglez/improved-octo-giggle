import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CloseSnapshotDoc } from "../../lib/closeAuthorization";
import type { PointOperation } from "../../types";

// #594: the authorized close seals exactly the point money the operator saw in
// the preview. The client reads the period's revision and its cuts/payments
// from the server, refuses when they no longer match what was reviewed, and
// sends the revision along so the rules refuse a close that went stale between
// the read and the write.

const mocks = vi.hoisted(() => ({
  revision: undefined as number | undefined,
  serverOps: [] as Array<Record<string, unknown>>,
  writeError: undefined as unknown,
  setDoc: vi.fn(),
  getDocFromServer: vi.fn(),
  getDocs: vi.fn(),
  getDocsFromServer: vi.fn(),
}));

vi.mock("./config", () => ({ getFirebase: () => ({ db: { name: "test-db" } }) }));
vi.mock("firebase/firestore", async (importOriginal) => ({
  ...await importOriginal<object>(),
  // Path descriptors instead of real references: the suite only needs to know
  // which document each read and write addressed.
  doc: (...segments: unknown[]) => ({ path: segments.join("/") }),
  collection: (...segments: unknown[]) => ({ path: segments.join("/") }),
  query: (ref: { path: string }, ...constraints: unknown[]) => ({ ref, constraints }),
  where: (field: string, op: string, value: unknown) => ({ field, op, value }),
  setDoc: mocks.setDoc,
  getDocFromServer: mocks.getDocFromServer,
  getDocs: mocks.getDocs,
  getDocsFromServer: mocks.getDocsFromServer,
}));

import { authorizeMonthlyClose } from "./firestoreData";

const NOW = "2026-11-21T12:00:00.000Z";
const snapshot = {
  id: "s1__2026-11__v1", storeId: "s1", period: "2026-11", version: 1, monthLabel: "noviembre 2026",
  totals: { salesCents: 136000, costCents: 90000, expensesCents: 27200, operatingResultCents: 18800, collectionsCents: 0 },
  coverageComplete: true, fingerprint: "fp", state: "closed",
  authorizedByUid: "u_owner", authorizedAt: NOW, createdBy: "u_owner", createdAt: NOW,
} as unknown as CloseSnapshotDoc;

const TOTALS = {
  grossSaleCents: 136000, commissionCents: 27200, netCents: 108800, soldCostCents: 90000,
  pendingCostUnits: 0, writeOffCostCents: 0, writeOffPendingUnits: 0, resultCents: 18800, remainingUnits: 7,
};

function corte(id: string, extra: Partial<PointOperation> = {}): PointOperation {
  return {
    id, storeId: "s1", pointId: "s1__mostrador", kind: "corte", confirmedBy: "u_owner", confirmedAt: NOW,
    status: "pendiente_de_cobro", effectiveDate: "2026-11-10", totals: TOTALS, ...extra,
  };
}

function cobro(id: string, extra: Partial<PointOperation> = {}): PointOperation {
  return {
    id, storeId: "s1", pointId: "s1__mostrador", kind: "cobro", confirmedBy: "u_owner", confirmedAt: NOW,
    corteId: "corte_a", amountCents: 108800, method: "cash", date: "2026-11-12", ...extra,
  };
}

const CONFLICT = {
  name: "PointCloseConflict",
  message: "Cambió un corte o cobro de este periodo. Revisa los importes antes de confirmar el cierre.",
};

describe("#594 authorizeMonthlyClose sella la revisión que se vio en la vista previa", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.revision = undefined;
    mocks.serverOps = [];
    mocks.writeError = undefined;
    mocks.getDocs.mockImplementation(async () => ({ empty: true, docs: [] }));
    mocks.getDocFromServer.mockImplementation(async () => ({ data: () => (mocks.revision === undefined ? undefined : { revision: mocks.revision }) }));
    mocks.getDocsFromServer.mockImplementation(async () => ({ docs: mocks.serverOps.map((data) => ({ id: data.id, data: () => data })) }));
    mocks.setDoc.mockImplementation(async () => {
      if (mocks.writeError) throw mocks.writeError;
    });
  });

  it("escribe el cierre con la revisión vigente cuando los cortes y cobros del periodo son los que se revisaron", async () => {
    mocks.revision = 4;
    const reviewed = [corte("corte_a"), cobro("cobro_1")];
    mocks.serverOps = reviewed;

    await expect(authorizeMonthlyClose(snapshot, reviewed)).resolves.toEqual({ id: snapshot.id, version: 1 });

    expect(mocks.setDoc).toHaveBeenCalledTimes(1);
    expect(mocks.setDoc.mock.calls[0][1]).toMatchObject({ id: snapshot.id, period: "2026-11", pointRevision: 4 });
  });

  it("si un corte del periodo se redujo después de la vista previa, no escribe y lo explica", async () => {
    mocks.revision = 5;
    const reduced = { ...TOTALS, grossSaleCents: 68000, commissionCents: 13600, netCents: 54400, soldCostCents: 45000, resultCents: 9400 };
    mocks.serverOps = [corte("corte_a", { status: "anulado" }), corte("corte_corr_x", { replacesCorteId: "corte_a", totals: reduced })];

    await expect(authorizeMonthlyClose(snapshot, [corte("corte_a")])).rejects.toMatchObject(CONFLICT);

    expect(mocks.setDoc).not.toHaveBeenCalled();
  });

  it("si se anuló un corte del periodo, no escribe", async () => {
    mocks.revision = 3;
    mocks.serverOps = [corte("corte_a", { status: "anulado" })];

    await expect(authorizeMonthlyClose(snapshot, [corte("corte_a")])).rejects.toMatchObject(CONFLICT);

    expect(mocks.setDoc).not.toHaveBeenCalled();
  });

  it("si entró un cobro del periodo después de la vista previa, no escribe", async () => {
    mocks.revision = 3;
    const reviewed = [corte("corte_a")];
    mocks.serverOps = [...reviewed, cobro("cobro_1")];

    await expect(authorizeMonthlyClose(snapshot, reviewed)).rejects.toMatchObject(CONFLICT);

    expect(mocks.setDoc).not.toHaveBeenCalled();
  });

  it("lo que no es dinero de puntos de este periodo no estorba: otro mes, otra tienda, surtidos y retiros", async () => {
    mocks.revision = 2;
    // The in-memory state of a platform admin holds every store; the server
    // query only answers with this store's operations.
    const reviewed = [
      corte("corte_nov"), corte("corte_oct", { effectiveDate: "2026-10-30" }),
      corte("corte_otra_tienda", { storeId: "s2", pointId: "s2__mostrador" }),
    ];
    mocks.serverOps = [
      ...reviewed.filter((op) => op.storeId === "s1"),
      { id: "surti_1", storeId: "s1", pointId: "s1__mostrador", kind: "surtido", confirmedBy: "u_owner", confirmedAt: NOW },
      { id: "reti_1", storeId: "s1", pointId: "s1__mostrador", kind: "retiro", confirmedBy: "u_owner", confirmedAt: NOW },
      cobro("cobro_dic", { date: "2026-12-03" }),
    ];

    await expect(authorizeMonthlyClose(snapshot, reviewed)).resolves.toEqual({ id: snapshot.id, version: 1 });

    expect(mocks.setDoc.mock.calls[0][1]).toMatchObject({ pointRevision: 2 });
  });

  it("si las reglas rechazan el cierre porque la revisión cambió entre la lectura y la escritura, lo explica como conflicto", async () => {
    mocks.revision = 4;
    mocks.serverOps = [corte("corte_a")];
    mocks.writeError = Object.assign(new Error("Missing or insufficient permissions."), { code: "permission-denied" });
    // The second read sees the revision a late correction moved.
    mocks.getDocFromServer
      .mockImplementationOnce(async () => ({ data: () => ({ revision: 4 }) }))
      .mockImplementationOnce(async () => ({ data: () => ({ revision: 5 }) }));

    // The review matched, so the write WAS attempted; the rules are what refused it.
    await expect(authorizeMonthlyClose(snapshot, [corte("corte_a")])).rejects.toMatchObject(CONFLICT);
    expect(mocks.setDoc).toHaveBeenCalledTimes(1);
  });

  it("un rechazo por otra causa (no es la dueña) se propaga tal cual", async () => {
    mocks.revision = 4;
    mocks.serverOps = [corte("corte_a")];
    const refusal = Object.assign(new Error("Missing or insufficient permissions."), { code: "permission-denied" });
    mocks.writeError = refusal;

    await expect(authorizeMonthlyClose(snapshot, [corte("corte_a")])).rejects.toBe(refusal);
    expect(mocks.setDoc).toHaveBeenCalledTimes(1);
  });

  it("un cliente antiguo que no entrega cortes revisados escribe sin revisión: las reglas deciden", async () => {
    mocks.revision = 4;

    await expect(authorizeMonthlyClose(snapshot)).resolves.toEqual({ id: snapshot.id, version: 1 });

    expect(mocks.setDoc.mock.calls[0][1]).not.toHaveProperty("pointRevision");
    expect(mocks.getDocFromServer).not.toHaveBeenCalled();
    expect(mocks.getDocsFromServer).not.toHaveBeenCalled();
  });

  it("reintento: si el cierre ya existe, responde idempotente sin volver a leer ni escribir", async () => {
    mocks.getDocs.mockResolvedValueOnce({ empty: false, docs: [{ id: snapshot.id, data: () => ({ version: 1 }) }] });

    await expect(authorizeMonthlyClose(snapshot, [corte("corte_a")])).resolves.toEqual({ id: snapshot.id, version: 1 });

    expect(mocks.setDoc).not.toHaveBeenCalled();
    expect(mocks.getDocFromServer).not.toHaveBeenCalled();
    expect(mocks.getDocsFromServer).not.toHaveBeenCalled();
  });
});
