import { getBlob, ref } from "firebase/storage";
import { getStorageInstance } from "./storage";

/**
 * Open the stored PDF for viewing: downloads the bytes with the Storage SDK
 * under the signed-in user's session (rules-checked, no lasting URL) and opens
 * a temporary object URL that the caller should revoke after use.
 */
export async function openPurchasePdf(documentPath: string): Promise<string> {
  const blob = await getBlob(ref(getStorageInstance(), documentPath));
  return URL.createObjectURL(blob);
}
