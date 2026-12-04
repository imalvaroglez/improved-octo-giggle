import { afterEach, describe, expect, it, vi } from "vitest";
import { PUBLIC_PROJECTION_WAIT_BUDGET_MS, waitForPublicProjectionResponse } from "./publicProjectionWait";

describe("waitForPublicProjectionResponse", () => {
  afterEach(() => vi.useRealTimers());

  it("sigue esperando un 404 si la publicación tarda más de 30 segundos", async () => {
    vi.useFakeTimers();
    const startedAt = Date.now();
    const expected = { name: "Pieza QA por ticket", storeId: "store_joyeria", stockSignal: "disponible" };
    const read = vi.fn(async () => Date.now() - startedAt < 31_000
      ? new Response(null, { status: 404 })
      : new Response(JSON.stringify(expected), { status: 200, headers: { "content-type": "application/json" } }));

    const result = waitForPublicProjectionResponse(read, PUBLIC_PROJECTION_WAIT_BUDGET_MS);
    await vi.advanceTimersByTimeAsync(31_000);

    const response = await result;
    expect(await response.json()).toEqual(expected);
    expect(read).toHaveBeenCalledTimes(32);
  });

  it.each([403, 500])("no convierte HTTP %i en espera por eventual publicación", async (status) => {
    const read = vi.fn(async () => new Response(null, { status }));

    await expect(waitForPublicProjectionResponse(read, PUBLIC_PROJECTION_WAIT_BUDGET_MS)).rejects.toThrow(`HTTP ${status}`);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("propaga un error real de lectura sin reintentar", async () => {
    const error = new TypeError("fetch failed");
    const read = vi.fn(async () => { throw error; });

    await expect(waitForPublicProjectionResponse(read, PUBLIC_PROJECTION_WAIT_BUDGET_MS)).rejects.toBe(error);
    expect(read).toHaveBeenCalledTimes(1);
  });
});
