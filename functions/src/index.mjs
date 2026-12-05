import { initializeApp } from "firebase-admin/app";
export { applyCredit, releaseCredit } from "./applyCredit.mjs";
export { refundCancelledOrder } from "./refundCancelledOrder.mjs";
export { applyOrderIncidentFinancialEvent, ensureOrderIncidentCommitmentSnapshot } from "./incidentRefundCommitment.mjs";
export { convertOrderToFirstSurtido } from "./convertOrderToPoint.mjs";
export { registerPointCut, registerPointCutPayment, annulPointCut, correctPointCut } from "./pointCut.mjs";
export { savePointIdentity } from "./pointIdentity.mjs";
export { stockPointFromWarehouse, withdrawFromPoint } from "./pointStock.mjs";
export { deliverPointExhibitors, confirmPointExhibitorCost, withdrawPointExhibitors } from "./pointExhibitors.mjs";

// Initialize the default Admin app once (the emulator may re-evaluate this
// module on reload; guard against double init).
const emulatorProjectId =
  process.env.FUNCTIONS_EMULATOR === "true" ? process.env.GCLOUD_PROJECT : undefined;
const adminOptions = emulatorProjectId ? { projectId: emulatorProjectId } : undefined;
if (!globalThis.__storeOsAdmin) globalThis.__storeOsAdmin = initializeApp(adminOptions);
