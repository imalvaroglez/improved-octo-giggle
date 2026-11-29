import { describe, expect, it } from "vitest";
import { corteRefusal } from "./corteEdits";

describe("#594 corteRefusal — el motivo de un rechazo", () => {
  it("usa el motivo del callable cuando lo explica, y el texto de un error de red", () => {
    const refusal = Object.assign(new Error("Este corte ya está anulado."), { code: "functions/failed-precondition" });
    expect(corteRefusal(refusal, "genérico")).toBe("Este corte ya está anulado.");
    expect(corteRefusal(new Error("Network request failed"), "genérico")).toBe("Network request failed");
  });

  it("un fallo interno opaco o sin mensaje cae en el texto genérico", () => {
    expect(corteRefusal(Object.assign(new Error("internal"), { code: "functions/internal" }), "genérico")).toBe("genérico");
    expect(corteRefusal(Object.assign(new Error(""), { code: "functions/failed-precondition" }), "genérico")).toBe("genérico");
    expect(corteRefusal(new Error("   "), "genérico")).toBe("genérico");
    expect(corteRefusal("boom", "genérico")).toBe("genérico");
    expect(corteRefusal(undefined, "genérico")).toBe("genérico");
  });
});
