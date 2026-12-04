function memoryMiB(value) {
  const match = typeof value === "string" && value.match(/^(\d+)(MiB|Mib)$/i);
  return match ? Number(match[1]) : undefined;
}

export function collectEmittedEndpointIssues(functions, contract) {
  const issues = [];
  if (!functions || typeof functions !== "object" || !Array.isArray(contract?.callables)) {
    return [{ code: "invalid-input", name: "", message: "No se recibió el manifiesto de funciones emitido." }];
  }
  const expectedNames = new Set(contract.callables);
  const actualNames = Object.keys(functions);
  for (const name of expectedNames) {
    if (!Object.hasOwn(functions, name)) issues.push({ code: "missing-emitted-endpoint", name });
  }
  for (const name of actualNames) {
    if (!expectedNames.has(name)) issues.push({ code: "unexpected-emitted-endpoint", name });
  }

  const expected = {
    platform: contract.generation === "GEN_2" ? "gcfv2" : undefined,
    region: [contract.region],
    availableMemoryMb: memoryMiB(contract.sourceOptions.memory),
    timeoutSeconds: contract.sourceOptions.timeoutSeconds,
    minInstances: contract.sourceOptions.minInstances,
    maxInstances: contract.sourceOptions.maxInstances,
  };
  for (const name of expectedNames) {
    const endpoint = functions[name]?.__endpoint;
    if (!endpoint || typeof endpoint !== "object") {
      issues.push({ code: "missing-endpoint-manifest", name });
      continue;
    }
    if (!endpoint.callableTrigger || typeof endpoint.callableTrigger !== "object") {
      issues.push({ code: "not-callable-endpoint", name });
    }
    for (const [field, value] of Object.entries(expected)) {
      if (value === undefined || JSON.stringify(endpoint[field]) !== JSON.stringify(value)) {
        issues.push({ code: "emitted-option-mismatch", name, field });
      }
    }
    for (const [field, omission] of Object.entries(contract.emittedOmissions || {})) {
      if (Object.hasOwn(endpoint, field)) issues.push({ code: "expected-emitted-omission-changed", name, field, reason: omission.reason });
    }
  }
  return issues;
}
