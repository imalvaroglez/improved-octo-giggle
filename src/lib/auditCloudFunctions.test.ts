import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AUDIT_STATUSES, assessInvokerPolicy } from "../../scripts/audit-cloud-functions-core.mjs";
import { auditProject, isIncomplete } from "../../scripts/audit-cloud-functions.mjs";

const contract = JSON.parse(readFileSync(new URL("../../scripts/functions-contract.json", import.meta.url), "utf8"));
const project = "store-os-dev";

function callableRecord(name: string, region: string) {
  return {
    name: `projects/${project}/locations/${region}/functions/${name}`,
    environment: "GEN_2",
    buildConfig: { runtime: "nodejs22", serviceAccount: "build@example.iam.gserviceaccount.com" },
    serviceConfig: {
      service: `projects/${project}/locations/${region}/services/${name}-${region}`,
      serviceAccountEmail: "runtime@example.iam.gserviceaccount.com",
      availableMemory: "256M",
      timeoutSeconds: 60,
      minInstanceCount: 0,
      maxInstanceCount: 5,
      maxInstanceRequestConcurrency: 80,
      ingressSettings: "ALLOW_ALL",
    },
  };
}

afterEach(() => vi.restoreAllMocks());

describe("Cloud Functions audit evidence", () => {
  it("does not mark a non-array inventory as verified", () => {
    const calls: string[][] = [];
    const report = auditProject(project, (args: string[]) => {
      calls.push(args);
      return { status: AUDIT_STATUSES.VERIFIED, value: {} };
    });

    expect(report.status).toBe(AUDIT_STATUSES.UNKNOWN);
    expect(isIncomplete(report)).toBe(true);
    expect(calls[0]).toContain("--regions=-");
  });

  it("preserves duplicate function names across regions instead of hiding retained resources", () => {
    const active = contract.callables[0];
    const records = [
      callableRecord(active, "us-central1"),
      callableRecord(active, "us-east1"),
      callableRecord("importPurchasePdf", "us-central1"),
      callableRecord("importPurchasePdf", "us-east1"),
    ];
    const report = auditProject(project, (args: string[]) => ({
      status: AUDIT_STATUSES.VERIFIED,
      value: args[0] === "functions" ? records : { bindings: [] },
    }));

    expect(report.functions[active].status).toBe(AUDIT_STATUSES.UNKNOWN);
    expect(report.outsideContract.filter((item) => item.name === "importPurchasePdf")).toHaveLength(2);
  });

  it("treats an empty, well-formed IAM policy as a real missing binding", () => {
    expect(assessInvokerPolicy({ bindings: [] }, contract.callableInvoker).status).toBe(AUDIT_STATUSES.DIVERGENT);
  });

  it.each([null, { bindings: [null] }, { bindings: [{}] }, { bindings: [{ role: "roles/run.invoker", members: "allUsers" }] }])(
    "treats malformed IAM policy %j as unknown",
    (policy) => {
      expect(assessInvokerPolicy(policy, contract.callableInvoker).status).toBe(AUDIT_STATUSES.UNKNOWN);
    }
  );

  it("keeps an incomplete project non-zero even when another callable is divergent", () => {
    const active = contract.callables[0];
    expect(isIncomplete({
      status: AUDIT_STATUSES.DIVERGENT,
      functions: {
        [active]: { status: AUDIT_STATUSES.DIVERGENT },
        other: { status: AUDIT_STATUSES.INACCESSIBLE },
      },
    })).toBe(true);
  });
});
