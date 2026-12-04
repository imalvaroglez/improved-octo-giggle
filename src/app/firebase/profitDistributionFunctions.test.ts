import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ call: vi.fn() }));
vi.mock("firebase/functions", () => ({ httpsCallable: () => mocks.call }));
vi.mock("./functions", () => ({ functionsInstance: () => ({}) }));

import { authorizeProfitDistributionTrusted } from "./profitDistributionFunctions";

describe("authorizeProfitDistributionTrusted", () => {
  beforeEach(() => mocks.call.mockReset());

  it("envía únicamente la intención al callable confiable", async () => {
    const input = {
      storeId: "s1", period: "2026-11", closeId: "s1__2026-11__v1", intentId: "attempt-1",
      authorizedAmountCents: 10000, split: { ferCents: 5000, oliviaCents: 3000, investorCents: 2000 },
    };
    mocks.call.mockResolvedValueOnce({ data: { id: "s1__2026-11__attempt-1" } });
    await expect(authorizeProfitDistributionTrusted(input)).resolves.toEqual({ id: "s1__2026-11__attempt-1" });
    expect(mocks.call).toHaveBeenCalledWith(input);
  });
});
