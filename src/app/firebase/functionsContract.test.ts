import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { collectCallableContractIssues } from "../../../scripts/functions-contract.mjs";
import { collectEmittedEndpointIssues } from "../../../scripts/functions-contract-runtime.mjs";
import {
  assessInvokerPolicy,
  AUDIT_STATUSES,
  classifyReadError,
  compareEffectiveReports,
  normalizeEffectiveFunction,
  sanitizeIamPolicy,
  validateProjects,
} from "../../../scripts/audit-cloud-functions-core.mjs";

const contract = {
  callables: ["alpha"],
  sourceOptions: {
    region: "us-east1",
    maxInstances: 3,
    retry: false,
    memory: "256MiB",
    timeoutSeconds: 30,
    minInstances: 0,
  },
};

const validEntry = 'export { alpha } from "./functions.mjs";';
const validFunctions = `export const alpha = onCall({
  region: "us-east1", maxInstances: 3, retry: false, memory: "256MiB",
  timeoutSeconds: 30, minInstances: 0,
}, async () => null);`;

function check(entrySource: string, moduleSource = validFunctions) {
  return collectCallableContractIssues({
    contract,
    entrySource,
    readModule: () => moduleSource,
  });
}

describe("Cloud Functions declarative contract", () => {
  it("matches callable exports and complete source options to the checked-in contract", () => {
    const checkedInContract = JSON.parse(readFileSync(resolve("scripts/functions-contract.json"), "utf8"));
    const entrySource = readFileSync(resolve("functions/src/index.mjs"), "utf8");
    const issues = collectCallableContractIssues({
      contract: checkedInContract,
      entrySource,
      readModule: (module: string) => readFileSync(resolve("functions/src", module), "utf8"),
    });
    expect(issues).toEqual([]);
    const functionsPackage = JSON.parse(readFileSync(resolve("functions/package.json"), "utf8"));
    expect(checkedInContract.runtime).toBe(`nodejs${functionsPackage.engines.node}`);
    expect(checkedInContract.projects).toEqual(["store-os-dev", "store-os-f7cf8"]);
    expect(checkedInContract.region).toBe(checkedInContract.sourceOptions.region);
    expect(checkedInContract.generation).toBe("GEN_2");
    expect(checkedInContract.callableInvoker).toEqual({ role: "roles/run.invoker", member: "allUsers", required: true });
  });

  it("validates the SDK-emitted endpoint manifest, including options omitted by firebase-functions", async () => {
    const checkedInContract = JSON.parse(readFileSync(resolve("scripts/functions-contract.json"), "utf8"));
    const emittedFunctions = await import(pathToFileURL(resolve("functions/src/index.mjs")).href);
    expect(collectEmittedEndpointIssues(emittedFunctions, checkedInContract)).toEqual([]);
  });

  it("fails when an SDK change starts emitting a field documented as omitted", () => {
    const issues = collectEmittedEndpointIssues({ alpha: { __endpoint: {
      platform: "gcfv2", region: ["us-east1"], availableMemoryMb: 256, timeoutSeconds: 30,
      minInstances: 0, maxInstances: 3, callableTrigger: {}, invoker: "public",
    } } }, {
      ...contract, generation: "GEN_2", region: "us-east1", emittedOmissions: { invoker: { reason: "test" } },
    });
    expect(issues).toContainEqual(expect.objectContaining({ code: "expected-emitted-omission-changed", field: "invoker" }));
  });

  it("matches every callable export and its full source options to the checked-in contract", () => {
    const checkedInContract = JSON.parse(readFileSync(resolve("scripts/functions-contract.json"), "utf8"));
    const entrySource = readFileSync(resolve("functions/src/index.mjs"), "utf8");
    const issues = collectCallableContractIssues({
      contract: checkedInContract,
      entrySource,
      readModule: (module: string) => readFileSync(resolve("functions/src", module), "utf8"),
    });
    expect(issues).toEqual([]);
  });

  it("accepts source exports and options that match the declared contract", () => {
    expect(check(validEntry)).toEqual([]);
  });

  it("reports a contract callable missing from the source exports", () => {
    expect(check("export {}; ")).toContainEqual(expect.objectContaining({ code: "missing-export", name: "alpha" }));
  });

  it("reports source callables absent from the declared contract", () => {
    const issues = collectCallableContractIssues({
      contract,
      entrySource: 'export { alpha, beta } from "./functions.mjs";',
      readModule: () => `${validFunctions}\nexport const beta = onCall({ region: "us-east1" }, async () => null);`,
    });
    expect(issues).toContainEqual(expect.objectContaining({ code: "unexpected-export", name: "beta" }));
  });

  it("fails when a callable's source options drift from the declared contract", () => {
    const changed = validFunctions.replace('region: "us-east1"', 'region: "us-west1"');
    expect(check(validEntry, changed)).toContainEqual(expect.objectContaining({ code: "options-mismatch", name: "alpha" }));
  });

  it("fails closed when a declared export is not a callable", () => {
    expect(check(validEntry, "export const alpha = () => null;"))
      .toContainEqual(expect.objectContaining({ code: "not-callable", name: "alpha" }));
  });

  it("reports source-read failures instead of treating missing evidence as parity", () => {
    const issues = collectCallableContractIssues({
      contract,
      entrySource: validEntry,
      readModule: () => { throw new Error("unavailable"); },
    });
    expect(issues).toContainEqual(expect.objectContaining({ code: "source-unavailable", name: "alpha" }));
  });

  it("accepts only explicitly allowed Firebase projects", () => {
    expect(validateProjects([], ["store-os-dev", "store-os-f7cf8"])).toEqual(["store-os-dev", "store-os-f7cf8"]);
    expect(() => validateProjects(["some-other-project"], ["store-os-dev", "store-os-f7cf8"]))
      .toThrow(/Solo se permite/);
  });

  it("distinguishes denied reads, missing resources, and API errors", () => {
    expect(classifyReadError({ stderr: "PERMISSION_DENIED: missing permission" })).toBe(AUDIT_STATUSES.INACCESSIBLE);
    expect(classifyReadError({ stderr: "NOT_FOUND: service" })).toBe(AUDIT_STATUSES.ABSENT);
    expect(classifyReadError({ stderr: "upstream unavailable" })).toBe(AUDIT_STATUSES.UNAVAILABLE);
  });

  it("requires an unconditional invoker binding and redacts principal identities", () => {
    const policy = { bindings: [
      { role: "roles/run.invoker", members: ["allUsers"] },
      { role: "roles/viewer", members: ["user:operator@example.com"], condition: { title: "operator@example.com" } },
    ] };
    const result = assessInvokerPolicy(policy, { role: "roles/run.invoker", member: "allUsers" });
    expect(result.status).toBe(AUDIT_STATUSES.VERIFIED);
    expect(JSON.stringify(result)).not.toContain("operator@example.com");
    expect(assessInvokerPolicy({ bindings: [{ role: "roles/run.invoker", members: ["allUsers"], condition: { title: "limited" } }] }, {
      role: "roles/run.invoker", member: "allUsers",
    }).status).toBe(AUDIT_STATUSES.DIVERGENT);
    expect(sanitizeIamPolicy(null).status).toBe(AUDIT_STATUSES.UNKNOWN);
    expect(assessInvokerPolicy({}, { role: "roles/run.invoker", member: "allUsers" }).status)
      .toBe(AUDIT_STATUSES.DIVERGENT);
  });

  it("marks absent effective fields unknown and concrete config drift divergent", () => {
    const expected = { effectiveOptions: { generation: "GEN_2", runtime: "nodejs22", region: "us-east1", memory: "256Mi" } };
    const partial = normalizeEffectiveFunction({
      name: "projects/store-os-dev/locations/us-east1/functions/alpha",
      environment: "GEN_2",
      buildConfig: { runtime: "nodejs22" },
      serviceConfig: {},
    }, expected);
    expect(partial.status).toBe(AUDIT_STATUSES.UNKNOWN);
    expect(partial.fields.region.status).toBe(AUDIT_STATUSES.VERIFIED);
    const drift = normalizeEffectiveFunction({
      name: "projects/store-os-dev/locations/us-west1/functions/alpha",
      environment: "GEN_2",
      buildConfig: { runtime: "nodejs20" },
      serviceConfig: {},
    }, expected);
    expect(drift.status).toBe(AUDIT_STATUSES.DIVERGENT);
  });

  it("compares environments without converting missing evidence into parity", () => {
    const functionReport = (runtime: string) => ({ status: AUDIT_STATUSES.VERIFIED, effective: {
      fields: { runtime: { status: AUDIT_STATUSES.VERIFIED, observed: runtime } },
    } });
    const [drift] = compareEffectiveReports({ functions: { alpha: functionReport("nodejs22") } },
      { functions: { alpha: functionReport("nodejs20") } }, ["alpha"]);
    expect(drift.status).toBe(AUDIT_STATUSES.DIVERGENT);
    const [missing] = compareEffectiveReports({ functions: { alpha: functionReport("nodejs22") } },
      { functions: {} }, ["alpha"]);
    expect(missing.status).toBe(AUDIT_STATUSES.UNKNOWN);
  });

  it("compares project identities by redacted fingerprint and records allowed differences", () => {
    const functionReport = (fingerprint: string) => ({ status: AUDIT_STATUSES.VERIFIED, effective: {
      fields: {}, identities: { build: { status: AUDIT_STATUSES.VERIFIED, fingerprint }, runtime: { status: AUDIT_STATUSES.VERIFIED, fingerprint } },
    }, invoker: { status: AUDIT_STATUSES.VERIFIED, observed: { bindings: [] } } });
    const [result] = compareEffectiveReports({ functions: { alpha: functionReport("a1") } },
      { functions: { alpha: functionReport("b2") } }, ["alpha"], [
        { field: "buildIdentity", reason: "project scoped" },
        { field: "runtimeIdentity", reason: "project scoped" },
      ]);
    expect(result.fields.buildIdentity.status).toBe("allowed-difference");
    expect(result.fields.runtimeIdentity.reason).toBe("project scoped");
  });
});
