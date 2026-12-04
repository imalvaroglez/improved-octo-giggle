const COMMIT_SHA = /^[0-9a-f]{40}$/i;
const VALID_CALLABLE_ERRORS = new Set(["UNAUTHENTICATED", "INVALID_ARGUMENT"]);

/** Classify a supplied read-only preflight envelope. This function performs no I/O. */
export function classifyPreflight(evidence, expected) {
  const failures = [];
  if (!evidence || typeof evidence !== "object" || Array.isArray(evidence)) {
    return { ok: false, failures: ["missing-or-invalid-evidence"] };
  }
  if (!expected || !COMMIT_SHA.test(expected.sha ?? "")) failures.push("expected-sha-invalid");
  if (typeof expected?.project !== "string" || !expected.project.trim()) failures.push("expected-project-missing");
  if (!Array.isArray(expected?.callables) || expected.callables.length === 0) failures.push("expected-callable-inventory-missing");
  if (!COMMIT_SHA.test(evidence.sha ?? "") || evidence.sha !== expected?.sha) failures.push("candidate-sha-mismatch");
  if (typeof evidence.project !== "string" || evidence.project !== expected?.project) failures.push("project-mismatch");

  const inventory = evidence.inventory;
  if (inventory?.status !== "verified" || inventory.project !== expected?.project || !Array.isArray(inventory.names)) {
    failures.push("inventory-incomplete-or-inaccessible");
  } else {
    const observed = [...new Set(inventory.names)].sort();
    const required = [...new Set(expected.callables || [])].sort();
    if (observed.length !== required.length || observed.some((name, index) => name !== required[index])) {
      failures.push("callable-inventory-mismatch");
    }
  }

  for (const name of expected?.callables || []) {
    const callable = evidence.callables?.[name];
    const expectedHost = `-${expected?.project}.cloudfunctions.net/`;
    if (!callable || typeof callable.url !== "string" || !callable.url.startsWith("https://")
      || !callable.url.includes(expectedHost) || !callable.url.endsWith(`/${name}`)) {
      failures.push(`${name}:url-absent-or-wrong-project`);
      continue;
    }
    if (callable.httpStatus === 403) {
      failures.push(`${name}:http-403-not-callable-proof`);
      continue;
    }
    const contentType = String(callable.contentType || "").split(";")[0].trim().toLowerCase();
    const firebaseStatus = callable.body?.error?.status;
    if (![400, 401].includes(callable.httpStatus) || contentType !== "application/json"
      || !VALID_CALLABLE_ERRORS.has(firebaseStatus)) {
      failures.push(`${name}:expected-firebase-callable-response-missing`);
    }
    const iam = evidence.iam?.[name];
    if (iam?.status !== "verified" || iam.project !== expected?.project || iam.callable !== name || iam.invoker !== "verified") {
      failures.push(`${name}:iam-api-or-invoker-permission-unverified`);
    }
  }
  return { ok: failures.length === 0, failures };
}
