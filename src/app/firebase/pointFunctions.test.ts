// The typed client of savePointIdentity turns the callable's "name taken"
// refusal into the error the screens recognise; everything else passes through.
import { describe, expect, it, vi, beforeEach } from "vitest";

const mocks = vi.hoisted(() => ({ call: vi.fn() }));
vi.mock("firebase/functions", () => ({ httpsCallable: () => mocks.call }));
vi.mock("./functions", () => ({ functionsInstance: () => ({}) }));

import { PointNameTakenError, pointIdentityRefusal, savePointIdentityTrusted } from "./pointFunctions";

const input = { action: "create" as const, storeId: "store_olivia", pointId: "store_olivia__vitrina", name: "Vitrina norte" };

describe("savePointIdentityTrusted", () => {
  beforeEach(() => {
    mocks.call.mockReset();
  });

  it("devuelve el punto que confirma el callable", async () => {
    const saved = { id: input.pointId, name: input.name };
    mocks.call.mockResolvedValueOnce({ data: saved });
    expect(await savePointIdentityTrusted(input)).toBe(saved);
    expect(mocks.call).toHaveBeenCalledWith(input);
  });

  it("traduce el nombre ocupado a PointNameTakenError", async () => {
    mocks.call.mockRejectedValueOnce(Object.assign(new Error("already-exists"), { code: "functions/already-exists" }));
    await expect(savePointIdentityTrusted(input)).rejects.toBeInstanceOf(PointNameTakenError);
  });

  it("devuelve nulo cuando el callable no guardó porque otra sesión cambió el nombre", async () => {
    mocks.call.mockResolvedValueOnce({ data: null });
    expect(await savePointIdentityTrusted({
      action: "rename", storeId: input.storeId, pointId: input.pointId, name: input.name, expectedName: "Vitrina centro",
    })).toBeNull();
  });

  it("otro rechazo del callable pasa intacto, con su mensaje", async () => {
    const denied = Object.assign(new Error("No tienes acceso a esta tienda."), { code: "functions/permission-denied" });
    mocks.call.mockRejectedValueOnce(denied);
    await expect(savePointIdentityTrusted(input)).rejects.toBe(denied);
  });
});

describe("pointIdentityRefusal", () => {
  it("devuelve el motivo del nombre ocupado y el del servidor cuando viene explicado", () => {
    expect(pointIdentityRefusal(new PointNameTakenError(), "genérico")).toBe("Ya existe un punto activo con ese nombre.");
    expect(pointIdentityRefusal(
      Object.assign(new Error("No tienes acceso a esta tienda."), { code: "functions/permission-denied" }), "genérico"))
      .toBe("No tienes acceso a esta tienda.");
  });

  it("para un fallo sin explicación usa el mensaje de la pantalla", () => {
    expect(pointIdentityRefusal(Object.assign(new Error("internal"), { code: "functions/internal" }), "genérico")).toBe("genérico");
    expect(pointIdentityRefusal(new Error("network"), "genérico")).toBe("genérico");
    expect(pointIdentityRefusal(undefined, "genérico")).toBe("genérico");
  });
});

describe("pointIdentityRefusal (#611: sin sufijo técnico, sin nombre de código)", () => {
  it("quita el estado HTTP que el SDK pega al final del motivo del servidor", () => {
    const denial = Object.assign(new Error("No tienes acceso a esta tienda. [403]"), { code: "functions/permission-denied" });
    expect(pointIdentityRefusal(denial, "genérico")).toBe("No tienes acceso a esta tienda.");
    const conflict = Object.assign(new Error("Otra edición quedó guardada primero. [409]"), { code: "functions/aborted" });
    expect(pointIdentityRefusal(conflict, "genérico")).toBe("Otra edición quedó guardada primero.");
  });

  it("sin motivo del servidor se lee el texto genérico de la pantalla, nunca el código", () => {
    const infra = Object.assign(new Error("not-found [404]"), { code: "functions/not-found" });
    expect(pointIdentityRefusal(infra, "No se pudo crear el punto de venta. Intenta de nuevo."))
      .toBe("No se pudo crear el punto de venta. Intenta de nuevo.");
    const internal = Object.assign(new Error("internal [500]"), { code: "functions/internal" });
    expect(pointIdentityRefusal(internal, "genérico")).toBe("genérico");
  });
});
