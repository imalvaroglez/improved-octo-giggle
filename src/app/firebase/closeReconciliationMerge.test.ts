import { beforeEach, describe, expect, it, vi } from "vitest";

// #632 (dictamen M2): `saveCloseReconciliation` used to replace the whole
// document, so a save from an OLDER build (e.g. the one still serving
// production during a deploy) silently erased fields it did not know about —
// reproduced live by Testing as the statement confirmation vanishing. The
// write must MERGE: keep every stored key this build does not manage, then
// overlay its own view. These tests pin the write-old-read-new contract
// without an emulator by intercepting the transaction primitives.

const mocks = vi.hoisted(() => ({
  runTransaction: vi.fn(),
}));

vi.mock("./config", () => ({ getFirebase: () => ({ db: { name: "test-db" } }) }));
vi.mock("firebase/firestore", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  doc: (...segments: unknown[]) => ({ path: segments.join("/") }),
  runTransaction: mocks.runTransaction,
}));

import { saveCloseReconciliation } from "./firestoreData";
import type { CloseReconciliationDoc } from "../../lib/collectionReconciliation";

const NOW = "2026-12-03T12:00:00.000Z";

/** The view an OLD build (pre-#632 production) holds of the document. */
const oldBuildDoc: CloseReconciliationDoc = {
  id: "s1__2026-11",
  storeId: "s1",
  period: "2026-11",
  observed: { cashCents: 120000, transferCents: 80000 },
  revision: 4,
  updatedBy: "u_old_build",
  updatedAt: NOW,
};

function fakeTransaction(stored: Record<string, unknown> | undefined) {
  const writes: Array<Record<string, unknown>> = [];
  const tx = {
    get: async () => ({
      exists: () => stored !== undefined,
      data: () => stored,
      get: (key: string) => stored?.[key],
    }),
    set: (_ref: unknown, payload: Record<string, unknown>) => {
      writes.push(payload);
    },
  };
  mocks.runTransaction.mockImplementation(async (_db, cb: (t: typeof tx) => Promise<unknown>) => cb(tx));
  return writes;
}

beforeEach(() => {
  mocks.runTransaction.mockReset();
});

describe("#632 saveCloseReconciliation preserva campos de builds coexistentes", () => {
  it("un guardado de build VIEJA no borra la confirmación escrita por la nueva", async () => {
    // The NEW build confirmed the shared-card statement total on revision 4.
    const writes = fakeTransaction({ ...oldBuildDoc, cardStatement: { businessCents: 95000 } });
    // The OLD build still runs elsewhere (deploy window) and saves its own
    // view of the SAME revision without ever knowing `cardStatement`.
    const saved = await saveCloseReconciliation({ ...oldBuildDoc, updatedBy: "u_prod_build" });
    expect(writes).toHaveLength(1);
    expect(writes[0].cardStatement).toEqual({ businessCents: 95000 });
    expect(writes[0].updatedBy).toBe("u_prod_build");
    expect(writes[0].revision).toBe(5);
    expect(saved.revision).toBe(5);
  });

  it("documentos nuevos se crean limpios: sin llaves ajenas, revisión 1", async () => {
    const writes = fakeTransaction(undefined);
    const fresh: CloseReconciliationDoc = { ...oldBuildDoc, revision: 0 };
    await saveCloseReconciliation(fresh);
    expect(writes).toHaveLength(1);
    expect(writes[0].revision).toBe(1);
    expect(Object.keys(writes[0]).sort()).toEqual(
      [...Object.keys(fresh)].sort()
    );
  });

  it("la revisión optimista sigue protegiendo la carrera entre sesiones", async () => {
    // Another session already bumped the revision the editor reviewed.
    fakeTransaction({ ...oldBuildDoc, revision: 5 });
    await expect(
      saveCloseReconciliation({ ...oldBuildDoc })
    ).rejects.toThrow(/CONFLICT: la conciliación cambió/);
  });
});
