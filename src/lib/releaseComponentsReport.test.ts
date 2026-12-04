import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { buildReleaseComponentReport, renderReleaseComponentReport } from "../../scripts/release-components-report.mjs";

const candidateSha = "a".repeat(40);
const previousSha = "b".repeat(40);

function report(overrides: Record<string, unknown> = {}) {
  return buildReleaseComponentReport({
    candidateSha,
    candidateVersion: "1.27.0",
    previousSha,
    project: "store-os-f7cf8",
    observedAt: "2026-12-03T20:00:00Z",
    runUrl: "https://github.com/example/repo/actions/runs/1",
    jobResults: { functions: "failure", rules: "skipped", frontend: "skipped" },
    frontend: { ready: true, target: "production", sourceSha: candidateSha, publicVersion: "1.27.0", deploymentVersion: "1.27.0", deployment: "dpl_123", url: "https://store-os-alpha.vercel.app", source: "Vercel metadata" },
    functions: [{ name: "applyCredit", revision: "applycredit-00042-abc", traffic: [{ revision: "applycredit-00042-abc", percent: 95 }, { revision: "applycredit-00041-def", percent: 5 }], sourceVersion: "f".repeat(40) }],
    rules: { firestore: { releaseId: "projects/store-os-f7cf8/releases/cloud.firestore", rulesetId: "projects/store-os-f7cf8/rulesets/abc", observedAt: "2026-12-03T20:00:00Z" } },
    ...overrides,
  });
}

describe("release component report", () => {
  it("associates frontend only with an exact candidate SHA", () => {
    expect(report().frontend.state).toBe("cambiado");
    expect(report({ frontend: { ready: true, target: "production", sourceSha: previousSha, publicVersion: "1.26.0", deploymentVersion: "1.26.0" } }).frontend.state).toBe("preservado");
    expect(report({ frontend: { ready: true, target: "production", sourceSha: "c".repeat(40), publicVersion: "1.27.0", deploymentVersion: "1.27.0" } }).frontend.state).toBe("desconocido");
    expect(report({ frontend: { ready: true, target: "preview", sourceSha: candidateSha, publicVersion: "1.27.0", deploymentVersion: "1.27.0" } }).frontend.state).toBe("desconocido");
    expect(report({ frontend: { ready: true, target: "production", sourceSha: candidateSha, publicVersion: "1.26.0", deploymentVersion: "1.27.0" } }).frontend.state).toBe("desconocido");
  });

  it("does not infer effective versions from successful or failed job results", () => {
    expect(report({ jobResults: { frontend: "success", functions: "failure", rules: "success" } }).frontend.state).toBe("cambiado");
    expect(report({ frontend: null, jobResults: { frontend: "success" } }).frontend.state).toBe("desconocido");
    expect(report({ frontend: null }).frontend.reason).toMatch(/READY/i);
  });

  it("preserves every traffic split and leaves missing revisions or traffic unknown", () => {
    const result = report();
    const fn = result.functions.find((entry: any) => entry.name === "applyCredit");
    expect(fn.trafficSummary).toBe("applycredit-00042-abc: 95%, applycredit-00041-def: 5%");
    expect(fn.state).toBe("desconocido");
    expect(fn.sourceVersion).toBe("f".repeat(40));
    expect(result.functions.find((entry: any) => entry.name === "releaseCredit").state).toBe("desconocido");
  });

  it("leaves traffic splits with missing percentages incomplete", () => {
    const result = report({ functions: [{ name: "applyCredit", revision: "applycredit-00042-abc", sourceSha: candidateSha, traffic: [{ revision: "applycredit-00042-abc", percent: 90 }] }] });
    const fn = result.functions.find((entry: any) => entry.name === "applyCredit");
    expect(fn.state).toBe("desconocido");
    expect(fn.reason).toMatch(/no suman 100/i);
  });

  it("compares effective function bundle hashes with a pre-deployment snapshot", () => {
    const current = { name: "applyCredit", revision: "applycredit-00042-abc", traffic: [{ revision: "applycredit-00042-abc", percent: 100 }], sourceVersion: "f".repeat(40) };
    const previousFunctions = [{ name: "applyCredit", sourceVersion: "e".repeat(40) }];
    expect(report({ functions: [current], previousFunctions }).functions.find((item: any) => item.name === "applyCredit").state).toBe("cambiado");
    expect(report({ functions: [current], previousFunctions: [{ name: "applyCredit", sourceVersion: "f".repeat(40) }] }).functions.find((item: any) => item.name === "applyCredit").state).toBe("preservado");
    expect(report({ functions: [current], previousFunctions: null }).functions.find((item: any) => item.name === "applyCredit").state).toBe("desconocido");
  });

  it("keeps same-name Cloud Run functions distinct by region and matches prior snapshots by region", () => {
    const result = report({
      functions: [
        { name: "applyCredit", region: "us-central1", revision: "applycredit-c1", traffic: [{ revision: "applycredit-c1", percent: 100 }], sourceVersion: "f".repeat(40) },
        { name: "applyCredit", region: "us-east1", revision: "applycredit-e1", traffic: [{ revision: "applycredit-e1", percent: 100 }], sourceVersion: "e".repeat(40) },
      ],
      previousFunctions: [
        { name: "applyCredit", region: "us-central1", sourceVersion: "f".repeat(40) },
        { name: "applyCredit", region: "us-east1", sourceVersion: "d".repeat(40) },
      ],
    }).functions.filter((item: any) => item.name === "applyCredit");

    expect(result).toHaveLength(2);
    expect(result.map((item: any) => item.region).sort()).toEqual(["us-central1", "us-east1"]);
    expect(result.find((item: any) => item.region === "us-central1").state).toBe("preservado");
    expect(result.find((item: any) => item.region === "us-east1").state).toBe("cambiado");
  });

  it("keeps the retained import function visible when the effective API list is unavailable", () => {
    const retained = report({ functions: [] }).functions.find((item: any) => item.name === "importPurchasePdf");
    expect(retained).toMatchObject({ kind: "retenida", state: "desconocido" });
  });

  it("labels skipped evidence as unverified and gives the release runbook next step", () => {
    const markdown = renderReleaseComponentReport(report({ frontend: null }));
    expect(markdown).toContain("No verificado");
    expect(markdown).toContain("#684");
  });

  it("makes build and rules results explicit job dependencies and never falls back to a stale local release tag", () => {
    const workflow = readFileSync(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8");
    const job = workflow.match(/  release-components-report:\n([\s\S]*?)(?=\n  [a-z][a-z0-9-]*:\n|$)/)?.[1] || "";
    expect(job).toMatch(/needs:.*build-test.*rules-and-e2e/);
    expect(job).toContain("git ls-remote");
    expect(job).not.toMatch(/git fetch[^\n]*release\/last[^\n]*\|\| true/);
  });

  it("requires exact source association before marking rules changed or preserved", () => {
    const result = report();
    expect(result.rules.find((item: any) => item.kind === "firestore").state).toBe("desconocido");
    expect(result.rules.find((item: any) => item.kind === "storage").state).toBe("desconocido");
    const currentRules = { firestore: { releaseId: "fs-release", rulesetId: "fs-new" }, storage: { releaseId: "storage-release", rulesetId: "storage-old" } };
    const previousRules = { firestore: { releaseId: "fs-release", rulesetId: "fs-old" }, storage: { releaseId: "storage-release", rulesetId: "storage-old" } };
    const compared = report({ rules: currentRules, previousRules });
    expect(compared.rules.find((item: any) => item.kind === "firestore").state).toBe("cambiado");
    expect(compared.rules.find((item: any) => item.kind === "storage").state).toBe("preservado");
    expect(report({ rules: { firestore: { ambiguous: true } } }).rules.find((item: any) => item.kind === "firestore").reason).toMatch(/ambigua/i);
  });

  it("records a partial release without treating old rules or frontend as the candidate", () => {
    const result = report({
      frontend: { ready: true, target: "production", sourceSha: previousSha, publicVersion: "1.26.0", deploymentVersion: "1.26.0" },
      functions: [
        { name: "applyCredit", revision: "applycredit-00042-abc", traffic: [{ revision: "applycredit-00042-abc", percent: 100 }], sourceSha: candidateSha },
        { name: "releaseCredit", revision: "releasecredit-00038-def", traffic: [{ revision: "releasecredit-00038-def", percent: 100 }], sourceSha: previousSha },
      ],
      rules: {
        firestore: { releaseId: "projects/store-os-f7cf8/releases/cloud.firestore", rulesetId: "projects/store-os-f7cf8/rulesets/old-fs", sourceSha: previousSha },
        storage: { releaseId: "projects/store-os-f7cf8/releases/firebase.storage/store-os.firebasestorage.app", rulesetId: "projects/store-os-f7cf8/rulesets/old-storage", sourceSha: previousSha },
      },
    });
    expect(result.frontend.state).toBe("preservado");
    expect(result.functions.find((item: any) => item.name === "applyCredit").state).toBe("cambiado");
    expect(result.functions.find((item: any) => item.name === "releaseCredit").state).toBe("preservado");
    expect(result.rules.every((item: any) => item.state === "preservado")).toBe(true);
  });

  it("rejects unknown Firebase projects and malformed SHA values", () => {
    expect(report({ project: "production-other" }).project).toBeNull();
    expect(report({ candidateSha: "not-a-sha", frontend: { sourceSha: candidateSha } }).frontend.state).toBe("desconocido");
  });

  it("sanitizes table delimiters and renders partial failures with explicit unknowns", () => {
    const result = report({ frontend: { source: "repo|secret", sourceSha: "bad" } });
    const markdown = renderReleaseComponentReport(result);
    expect(markdown).toContain("Functions: failure");
    expect(markdown).toContain("Firestore Rules");
    expect(markdown).toContain("desconocido");
    expect(markdown).not.toContain("repo|secret");
    expect(markdown).toContain("Un campo `desconocido` o estado «No verificado»");
  });
});
