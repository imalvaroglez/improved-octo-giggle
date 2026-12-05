import { describe, expect, it } from "vitest";
import { orderCountsTowardToPay, orderTotals } from "./orders";
import { buildHomeScaleFixture } from "../../e2e/home-scale-fixtures";

describe("fixtures de medición de Inicio (#666)", () => {
  it.each([50, 100, 300])("genera exactamente %i pedidos activos con pagos coherentes", (volume) => {
    const fixture = buildHomeScaleFixture(volume, Date.UTC(2026, 11, 4));
    const active = fixture.orders.filter((order) => orderCountsTowardToPay(order));

    expect(fixture.orders).toHaveLength(volume);
    expect(active).toHaveLength(volume);
    expect(new Set(fixture.orders.map((order) => order.paymentStatus))).toEqual(new Set(["unpaid", "partial"]));
    expect(fixture.orders.filter((order) => order.paymentStatus === "partial").every((order) => {
      const { paid, estimatedTotal } = orderTotals(order);
      return paid > 0 && paid < estimatedTotal;
    })).toBe(true);
    expect(fixture.orders[0].customerId).toBe("c_666_target");
    expect(fixture.customers.find((customer) => customer.id === "c_666_target")?.name).toBe("Clienta caso de actualización");
  });
});
