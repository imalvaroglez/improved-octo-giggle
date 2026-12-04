import { httpsCallable } from "firebase/functions";
import { functionsInstance } from "./functions";
import type { ProfitDistributionDoc } from "../../lib/profitDistribution";

export type AuthorizeProfitDistributionInput = Pick<
  ProfitDistributionDoc,
  "storeId" | "period" | "closeId" | "intentId" | "authorizedAmountCents" | "split"
>;

export async function authorizeProfitDistributionTrusted(
  input: AuthorizeProfitDistributionInput
): Promise<{ id: string }> {
  const call = httpsCallable<AuthorizeProfitDistributionInput, { id: string }>(
    functionsInstance(), "authorizeProfitDistribution"
  );
  return (await call(input)).data;
}
