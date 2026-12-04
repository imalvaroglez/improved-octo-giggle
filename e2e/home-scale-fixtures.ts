import { orderCountsTowardToPay } from "../src/lib/orders";
import type { Order } from "../src/types";

const VOLUMES = [50, 100, 300] as const;
const STORE_ID = "store_olivia";
const STATUSES = ["asked", "quoted", "confirmed", "preparing", "ready", "delivered"] as const;

type ScaleOrder = Order & Record<string, unknown> & { paymentsReceivedCents: number };

export function buildHomeScaleFixture(volume: number, startTimeMs = Date.now()) {
  if (!VOLUMES.includes(volume as (typeof VOLUMES)[number])) {
    throw new RangeError(`Volumen no soportado para la medición: ${volume}`);
  }

  const customers = [
    { id: "c_666_target", storeId: STORE_ID, name: "Clienta caso de actualización", createdAt: "2026-10-01T00:00:00.000Z", updatedAt: "2026-10-01T00:00:00.000Z" },
    ...Array.from({ length: 10 }, (_, index) => ({
      id: `c_666_${index}`,
      storeId: STORE_ID,
      name: `Clienta ${index}`,
      createdAt: "2026-10-01T00:00:00.000Z",
      updatedAt: "2026-10-01T00:00:00.000Z",
    })),
  ];

  const orders: ScaleOrder[] = Array.from({ length: volume }, (_, index) => {
    const quantity = 1 + (index % 3);
    const unitPrice = 150 + (index % 7) * 25;
    const items = Array.from({ length: 1 + (index % 4) }, (_, lineIndex) => ({
      lineId: `l${lineIndex}`,
      productId: `p_666_${(index + lineIndex) % 20}`,
      productName: `Pieza ${(index + lineIndex) % 20}`,
      quantity,
      unitPrice,
      subtotal: quantity * unitPrice,
      cost: 80,
    }));
    const totalCents = items.reduce((sum, line) => sum + Number(line.subtotal) * 100, 0);
    const isPartial = index % 3 !== 0;
    const timestamp = new Date(startTimeMs - index * 60_000).toISOString();

    const order: ScaleOrder = {
      id: `order_666_${index}`,
      storeId: STORE_ID,
      customerId: index === 0 ? "c_666_target" : `c_666_${index % 10}`,
      items,
      deposit: 0,
      paymentsReceivedCents: isPartial ? Math.floor(totalCents / 2) : 0,
      paymentStatus: isPartial ? "partial" : "unpaid",
      orderStatus: STATUSES[index % STATUSES.length],
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    return order;
  });

  const activeCount = orders.filter((order) => orderCountsTowardToPay(order)).length;
  if (activeCount !== volume) {
    throw new Error(`La fixture solicitó ${volume} pedidos activos y produjo ${activeCount}.`);
  }

  return { customers, orders };
}
