const SHA = /^[0-9a-f]{40}$/i;
const COMPONENTS = Object.freeze(["functions", "firestoreRules", "storageRules", "frontend"]);

/**
 * Classify synthetic or supplied read-only release evidence. This function
 * never reads external state, runs commands, or authorizes a mutation.
 */
export function classifyRecovery(evidence) {
  const reasons = [];
  const hold = (path, reason) => ({ path, mutationAllowed: false, reasons: [...reasons, reason] });
  if (!evidence || typeof evidence !== "object" || Array.isArray(evidence)) {
    return hold("hold-inventory-incomplete", "missing or malformed evidence");
  }
  if (!SHA.test(evidence.candidateSha ?? "") || !SHA.test(evidence.previousSha ?? "")
    || evidence.candidateSha === evidence.previousSha || !evidence.releaseWindow) {
    return hold("hold-inventory-incomplete", "candidate, previous SHA, or release window is invalid");
  }
  const gate = evidence.recoveryGate;
  if (gate?.ok !== true || gate.candidateSha !== evidence.candidateSha || gate.releaseWindow !== evidence.releaseWindow) {
    return hold("stop-recovery-gate", "current #693 gate evidence is absent, denied, or bound to another candidate/window");
  }

  const componentEvidence = evidence.components;
  if (!componentEvidence || Object.keys(componentEvidence).some((name) => !COMPONENTS.includes(name)) || COMPONENTS.some((name) => {
    const item = componentEvidence[name];
    return !item || item.verified !== true || !SHA.test(item.sha ?? "")
      || !item.evidenceRef || ![evidence.candidateSha, evidence.previousSha].includes(item.sha);
  })) {
    return hold("hold-inventory-incomplete", "a component SHA is unknown, unexpected, or lacks evidence");
  }
  const frontendCache = evidence.frontendCache;
  if (!frontendCache || !["compatible", "incompatible"].includes(frontendCache.status) || !frontendCache.evidenceRef) {
    return hold("hold-cache-compatibility-unknown", "cached frontend asset compatibility is unknown");
  }
  const observedComponents = new Set(Object.values(componentEvidence).map((item) => item.sha));
  if (![evidence.candidateSha, evidence.previousSha].includes(evidence.releaseTagSha)) {
    return hold("hold-inventory-incomplete", "release tag SHA is unknown or unexpected");
  }
  if (observedComponents.size === 1 && observedComponents.has(evidence.candidateSha) && frontendCache.status === "compatible") {
    if (evidence.releaseTagSha !== evidence.candidateSha) {
      return {
        path: "reconcile-release-metadata",
        mutationAllowed: false,
        reasons: ["all components report the candidate SHA; verify publication evidence before reconciling the release tag"],
      };
    }
    return {
      path: "fully-reconciled",
      mutationAllowed: false,
      reasons: ["all component SHAs and release tag match; no recovery mutation is proposed"],
    };
  }

  const compatibility = evidence.compatibility;
  if (!compatibility || !["compatible", "incompatible"].includes(compatibility.status) || !compatibility.evidenceRef) {
    return hold("hold-compatibility-unknown", "mixed component state lacks verified compatibility evidence");
  }
  if (compatibility.status === "compatible" && frontendCache.status === "compatible") {
    return {
      path: "forward-fix-pending-po-approval",
      mutationAllowed: false,
      reasons: ["synthetic compatibility evidence supports a forward-fix candidate; PO authorization and guarded CI execution remain required"],
    };
  }
  if (compatibility.status !== "incompatible") {
    return hold("hold-incompatible-cache", "frontend cache and component compatibility are not both proven incompatible");
  }
  if (evidence.rollback?.reversible !== true || !evidence.rollback.evidenceRef) {
    return hold("hold-no-proven-rollback", "incompatibility is observed but rollback reversibility is not evidenced");
  }
  return {
    path: "rollback-pending-po-approval",
    mutationAllowed: false,
    reasons: ["synthetic evidence supports rollback eligibility; PO authorization and guarded CI execution remain required"],
  };
}
