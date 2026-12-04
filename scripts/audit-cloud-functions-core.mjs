import { createHash } from "node:crypto";

export const AUDIT_STATUSES = Object.freeze({
  VERIFIED: "verified",
  DIVERGENT: "divergent",
  UNKNOWN: "unknown",
  INACCESSIBLE: "inaccessible",
  ABSENT: "absent",
  UNAVAILABLE: "unavailable",
});

export function validateProjects(projects, allowedProjects) {
  const requested = projects.length ? projects : allowedProjects;
  const invalid = requested.filter((project) => !allowedProjects.includes(project));
  if (invalid.length) throw new Error("Solo se permite auditar store-os-dev y store-os-f7cf8.");
  return [...new Set(requested)];
}

export function classifyReadError(error) {
  const message = [error?.stderr, error?.message].filter(Boolean).join(" ");
  if (/PERMISSION_DENIED|permission denied|\b403\b|forbidden/i.test(message)) return AUDIT_STATUSES.INACCESSIBLE;
  if (/NOT_FOUND|not found|\b404\b/i.test(message)) return AUDIT_STATUSES.ABSENT;
  return AUDIT_STATUSES.UNAVAILABLE;
}

function redactIdentity(value) {
  return String(value).replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "<redacted>");
}

export function sanitizeIamPolicy(policy) {
  if (!policy || typeof policy !== "object" || (policy.bindings !== undefined && !Array.isArray(policy.bindings))) {
    return { status: AUDIT_STATUSES.UNKNOWN, bindings: [] };
  }
  const sourceBindings = policy.bindings || [];
  if (sourceBindings.some((binding) => !binding || typeof binding !== "object"
    || typeof binding.role !== "string" || !binding.role.trim()
    || !Array.isArray(binding.members)
    || binding.members.some((member) => typeof member !== "string" || !member.trim())
    || (binding.condition !== undefined && binding.condition !== null
      && (typeof binding.condition !== "object" || Array.isArray(binding.condition)
        || ["title", "description", "expression", "location"].some((key) => binding.condition[key] !== undefined && typeof binding.condition[key] !== "string"))))) {
    return { status: AUDIT_STATUSES.UNKNOWN, bindings: [] };
  }
  const bindings = sourceBindings.map((binding) => ({
    role: binding.role,
    members: binding.members.map((member) => {
      if (member === "allUsers" || member === "allAuthenticatedUsers") return member;
      const separator = member.indexOf(":");
      return separator < 0 ? "principal:<redacted>" : `${member.slice(0, separator)}:<redacted>`;
    }).sort(),
    condition: binding.condition ? {
      title: redactIdentity(binding.condition.title || ""),
      description: redactIdentity(binding.condition.description || ""),
      expression: redactIdentity(binding.condition.expression || ""),
      location: redactIdentity(binding.condition.location || ""),
    } : null,
  })).sort((a, b) => `${a.role}:${a.members.join(",")}`.localeCompare(`${b.role}:${b.members.join(",")}`));
  return { status: AUDIT_STATUSES.VERIFIED, bindings };
}

export function assessInvokerPolicy(policy, contract) {
  const sanitized = sanitizeIamPolicy(policy);
  if (sanitized.status !== AUDIT_STATUSES.VERIFIED) return { status: AUDIT_STATUSES.UNKNOWN, sanitized };
  const binding = (policy.bindings || []).find((candidate) => candidate.role === contract.role
    && (candidate.members || []).includes(contract.member)
    && !candidate.condition);
  return {
    status: binding ? AUDIT_STATUSES.VERIFIED : AUDIT_STATUSES.DIVERGENT,
    expected: { role: contract.role, member: contract.member, unconditional: true },
    observed: sanitized,
  };
}

export function normalizeEffectiveFunction(functionRecord, contract) {
  if (!functionRecord || typeof functionRecord !== "object") {
    return { status: AUDIT_STATUSES.UNKNOWN, fields: {} };
  }
  const resourceName = functionRecord.name || "";
  const pieces = resourceName.split("/");
  const region = pieces.length >= 4 && pieces[2] === "locations" ? pieces[3] : undefined;
  const service = functionRecord.serviceConfig || {};
  const actual = {
    generation: functionRecord.environment,
    runtime: functionRecord.buildConfig?.runtime,
    region,
    memory: service.availableMemory,
    timeoutSeconds: service.timeoutSeconds,
    minInstances: service.minInstanceCount,
    maxInstances: service.maxInstanceCount,
    concurrency: service.maxInstanceRequestConcurrency,
    ingress: service.ingressSettings,
  };
  const identities = {
    build: identityFingerprint(functionRecord.buildConfig?.serviceAccount),
    runtime: identityFingerprint(service.serviceAccountEmail),
  };
  const fields = {};
  let hasDifference = false;
  let hasUnknown = false;
  for (const [name, expected] of Object.entries(contract.effectiveOptions)) {
    const observed = actual[name];
    const status = observed === undefined || observed === null
      ? AUDIT_STATUSES.UNKNOWN
      : observed === expected ? AUDIT_STATUSES.VERIFIED : AUDIT_STATUSES.DIVERGENT;
    fields[name] = { status, expected, observed: observed ?? null };
    hasDifference ||= status === AUDIT_STATUSES.DIVERGENT;
    hasUnknown ||= status === AUDIT_STATUSES.UNKNOWN;
  }
  for (const identity of Object.values(identities)) hasUnknown ||= identity.status === AUDIT_STATUSES.UNKNOWN;
  return {
    status: hasDifference ? AUDIT_STATUSES.DIVERGENT : hasUnknown ? AUDIT_STATUSES.UNKNOWN : AUDIT_STATUSES.VERIFIED,
    fields,
    identities,
    serviceName: typeof service.service === "string" ? service.service.split("/").pop() : null,
  };
}

function identityFingerprint(value) {
  if (typeof value !== "string" || value.length === 0) return { status: AUDIT_STATUSES.UNKNOWN, fingerprint: null };
  return {
    status: AUDIT_STATUSES.VERIFIED,
    fingerprint: createHash("sha256").update(value).digest("hex").slice(0, 16),
  };
}

export function compareEffectiveReports(dev, production, callableNames, allowedDifferences = []) {
  return callableNames.map((name) => {
    const left = dev.functions?.[name];
    const right = production.functions?.[name];
    const fields = {};
    const allKeys = new Set([
      ...Object.keys(left?.effective?.fields || {}),
      ...Object.keys(right?.effective?.fields || {}),
    ]);
    for (const key of allKeys) {
      const a = left?.effective?.fields?.[key]?.observed;
      const b = right?.effective?.fields?.[key]?.observed;
      fields[key] = a == null || b == null
        ? { status: AUDIT_STATUSES.UNKNOWN, dev: a ?? null, production: b ?? null }
        : { status: a === b ? AUDIT_STATUSES.VERIFIED : AUDIT_STATUSES.DIVERGENT, dev: a, production: b };
    }
    const devPolicy = left?.invoker?.observed?.bindings;
    const productionPolicy = right?.invoker?.observed?.bindings;
    fields.iamBindings = !devPolicy || !productionPolicy
      ? { status: AUDIT_STATUSES.UNKNOWN, dev: devPolicy ?? null, production: productionPolicy ?? null }
      : { status: JSON.stringify(devPolicy) === JSON.stringify(productionPolicy) ? AUDIT_STATUSES.VERIFIED : AUDIT_STATUSES.DIVERGENT,
        dev: devPolicy, production: productionPolicy };
    for (const identity of ["build", "runtime"]) {
      const a = left?.effective?.identities?.[identity]?.fingerprint;
      const b = right?.effective?.identities?.[identity]?.fingerprint;
      const exception = allowedDifferences.find((entry) => entry.field === `${identity}Identity`);
      const status = a == null || b == null ? AUDIT_STATUSES.UNKNOWN
        : a === b ? AUDIT_STATUSES.VERIFIED : exception ? "allowed-difference" : AUDIT_STATUSES.DIVERGENT;
      fields[`${identity}Identity`] = {
        status,
        dev: a ?? null,
        production: b ?? null,
        ...(status === "allowed-difference" ? { reason: exception.reason } : {}),
      };
    }
    if (!left || !right) return { name, status: AUDIT_STATUSES.UNKNOWN, fields };
    const divergent = Object.values(fields).some((field) => field.status === AUDIT_STATUSES.DIVERGENT)
      || left?.invoker?.status === AUDIT_STATUSES.DIVERGENT || right?.invoker?.status === AUDIT_STATUSES.DIVERGENT;
    const incomplete = left?.status !== AUDIT_STATUSES.VERIFIED || right?.status !== AUDIT_STATUSES.VERIFIED
      || left?.invoker?.status !== AUDIT_STATUSES.VERIFIED || right?.invoker?.status !== AUDIT_STATUSES.VERIFIED
      || Object.values(fields).some((field) => field.status === AUDIT_STATUSES.UNKNOWN);
    return { name, status: divergent ? AUDIT_STATUSES.DIVERGENT : incomplete ? AUDIT_STATUSES.UNKNOWN : AUDIT_STATUSES.VERIFIED, fields };
  });
}
