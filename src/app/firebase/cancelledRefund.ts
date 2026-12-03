import { httpsCallable } from "firebase/functions";
import { functionsInstance } from "./functions";

export type CancelledRefundParams = {
  storeId: string;
  orderId: string;
  paymentId: string;
  amountCents: number;
  method: "cash" | "transfer";
  date: string;
  note: string;
};

/** The server rechecks owner access and available money in one fresh transaction. */
export async function refundCancelledOrderTrusted(params: CancelledRefundParams): Promise<void> {
  const call = httpsCallable<CancelledRefundParams, { paymentId: string; alreadyRegistered: boolean }>(
    functionsInstance(),
    "refundCancelledOrder",
  );
  await call(params);
}
