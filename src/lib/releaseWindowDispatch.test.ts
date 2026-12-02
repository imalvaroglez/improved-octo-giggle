// #565 — release-window dispatch contract, tested against a MOCKED gh
// executable: no network, no credentials, no workflow is ever dispatched.
// The mock records every invocation (argv) and answers from a per-call
// script (answers.json): a key maps to ONE answer or an ARRAY consumed in
// call order (first call → [0], second → [1]…), so the tests can prove
// exactly WHICH run id was watched or canceled — the defect of the incident
// was watching the WRONG one.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const REPO_ROOT = join(import.meta.dirname, "..", "..");
const SCRIPT = join(REPO_ROOT, "scripts", "release-window-dispatch.mjs");
const WORKFLOW = readFileSync(join(REPO_ROOT, ".github", "workflows", "release-window.yml"), "utf8");

const FROZEN_SHA = "0bcb2651628af8f779821fdcaa27f4f6265d06a0";
const OLD_FAILED_RUN = "45892399080"; // the previous failed run of the SAME SHA (incident)
const NEW_RUN = "45894956083"; // the run THIS dispatch created (incident)

type Answer = { exit?: number; out?: string; err?: string };
type Scenario = Record<string, Answer | Answer[]>;

let dir: string;

function runScript(scenario: Scenario, env: Record<string, string> = {}) {
  const base = mkdtempSync(join(dir, "run-"));
  mkdirSync(join(base, "bin"));
  writeFileSync(join(base, "state.json"), JSON.stringify({ answers: scenario, counts: {} }));
  writeFileSync(join(base, "calls.log"), "");
  // Static mock: no generated code, no closures — all behavior comes from
  // state.json, including the per-key call ordinal (persisted on disk).
  writeFileSync(
    join(base, "bin", "gh"),
    `#!/usr/bin/env node
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
const base = process.env.MOCK_GH_BASE;
const state = JSON.parse(readFileSync(base + "/state.json", "utf8"));
const args = process.argv.slice(2);
const key = args.join(" ");
appendFileSync(base + "/calls.log", JSON.stringify(args) + "\\n");
state.counts[key] = (state.counts[key] ?? 0) + 1;
writeFileSync(base + "/state.json", JSON.stringify(state));
const scripted = state.answers[key];
let hit;
if (Array.isArray(scripted)) hit = scripted[state.counts[key] - 1] ?? scripted[scripted.length - 1];
else if (scripted) hit = scripted;
if (hit) {
  if (hit.out !== undefined) process.stdout.write(hit.out);
  if (hit.err !== undefined) process.stderr.write(hit.err);
  process.exit(hit.exit ?? 0);
}
process.stderr.write("mock gh: no scripted answer for " + key + "\\n");
process.exit(3);
`,
    { mode: 0o755 }
  );
  const githubOutput = join(base, "github_output.txt");
  const githubSummary = join(base, "github_summary.md");
  writeFileSync(githubOutput, "");
  writeFileSync(githubSummary, "");
  const res = spawnSync("node", [SCRIPT], {
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${join(base, "bin")}:${process.env.PATH}`,
      MOCK_GH_BASE: base,
      FROZEN_SHA,
      GITHUB_OUTPUT: githubOutput,
      GITHUB_STEP_SUMMARY: githubSummary,
      RELEASE_WINDOW_POLL_SECONDS: "0",
      RELEASE_WINDOW_POLL_ATTEMPTS: env.RELEASE_WINDOW_POLL_ATTEMPTS ?? "6",
      ...env,
    },
  });
  const calls = readFileSync(join(base, "calls.log"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as string[]);
  return {
    status: res.status,
    stderr: res.stderr,
    calls,
    output: readFileSync(githubOutput, "utf8"),
    summary: readFileSync(githubSummary, "utf8"),
  };
}

/** The watched run id — the exact question of the incident. */
function watchedRun(calls: string[][]): string | null {
  const watch = calls.find((args) => args[0] === "run" && args[1] === "watch");
  return watch ? watch[2] : null;
}

function canceledRuns(calls: string[][]): string[] {
  return calls.filter((args) => args[0] === "run" && args[1] === "cancel").map((args) => args[2]);
}

const DISPATCH_KEY = "workflow run ci.yml --ref main -f release_production=true";
const viewKey = (id: string) => `run view ${id} --json databaseId,headSha,status`;
const watchKey = (id: string) => `run watch ${id} --exit-status --interval 30`;

const dispatchPrints = (id: string): Answer => ({
  out: `✓ Created workflow "ci.yml" (release)\nhttps://github.com/imalvaroglez/store-os/actions/runs/${id}`,
});
const viewRun = (id: string, status: string): Answer => ({
  out: JSON.stringify({ databaseId: Number(id), headSha: FROZEN_SHA, status }),
});

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "rel565-"));
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("#565 despacho de la ventana — contrato por ID exacto (gh simulado)", () => {
  it("incidente: se vigila el run devuelto por ESTE despacho, no el fallido anterior", () => {
    // `workflow run` prints the NEW run's URL; a `run list` one second later
    // would still return ONLY the previous failed run of the same frozen SHA
    // (the incident) — the fixed logic never asks `run list` at all.
    const res = runScript({
      [DISPATCH_KEY]: dispatchPrints(NEW_RUN),
      [viewKey(NEW_RUN)]: viewRun(NEW_RUN, "completed"),
      [watchKey(NEW_RUN)]: { exit: 0 },
      [watchKey(OLD_FAILED_RUN)]: { err: `Run CI (${OLD_FAILED_RUN}) has already completed with 'failure'`, exit: 1 },
    });
    expect(res.status).toBe(0);
    expect(watchedRun(res.calls)).toBe(NEW_RUN);
    expect(canceledRuns(res.calls)).toEqual([]);
    expect(res.output).toBe(`run_id=${NEW_RUN}\n`);
    expect(res.calls.some((args) => args[0] === "run" && args[1] === "list")).toBe(false);
  });

  it("el run propio aparece TARDE (404 dos veces): sigue consultando ESE id y luego lo vigila", () => {
    const res = runScript({
      [DISPATCH_KEY]: dispatchPrints(NEW_RUN),
      // Call order: 404, 404, then the run appears (queued).
      [viewKey(NEW_RUN)]: [{ exit: 1, err: "HTTP 404: Not Found" }, { exit: 1, err: "HTTP 404: Not Found" }, viewRun(NEW_RUN, "queued")],
      [watchKey(NEW_RUN)]: { exit: 0 },
    });
    const views = res.calls.filter((args) => args[0] === "run" && args[1] === "view").length;
    expect(res.status).toBe(0);
    expect(views).toBe(3);
    expect(watchedRun(res.calls)).toBe(NEW_RUN);
  });

  it("dos despachos del mismo SHA vigilan cada uno SU PROPIO id (sin cruce)", () => {
    const scenario = (id: string): Scenario => ({
      [DISPATCH_KEY]: dispatchPrints(id),
      [viewKey(id)]: viewRun(id, "completed"),
      [watchKey(id)]: { exit: 0 },
    });
    const a = runScript(scenario("111"));
    const b = runScript(scenario("222"));
    expect(a.status).toBe(0);
    expect(b.status).toBe(0);
    expect(watchedRun(a.calls)).toBe("111");
    expect(watchedRun(b.calls)).toBe("222");
  });

  it("timeout: el run propio nunca aparece — falla cerrado, sin vigilar ni cancelar NADA", () => {
    const res = runScript({
      [DISPATCH_KEY]: dispatchPrints(NEW_RUN),
      [viewKey(NEW_RUN)]: { exit: 1, err: "HTTP 404: Not Found" },
      [watchKey(NEW_RUN)]: { exit: 0 },
      [`run cancel ${NEW_RUN}`]: { exit: 0 },
    });
    expect(res.status).toBe(1);
    expect(watchedRun(res.calls)).toBeNull();
    expect(canceledRuns(res.calls)).toEqual([]);
    expect(res.summary).toContain("NADA se liberó");
    expect(res.output).not.toContain("run_id=");
  });

  it("SHA distinto en el ID propio: falla y cancela SOLO ese id (nadie más recibe cancel)", () => {
    const OTHER_SHA = "f".repeat(40);
    const res = runScript({
      [DISPATCH_KEY]: dispatchPrints(NEW_RUN),
      [viewKey(NEW_RUN)]: { out: JSON.stringify({ databaseId: Number(NEW_RUN), headSha: OTHER_SHA, status: "in_progress" }) },
      [`run cancel ${NEW_RUN}`]: { exit: 0 },
      [`run cancel ${OLD_FAILED_RUN}`]: { exit: 0 },
      [watchKey(NEW_RUN)]: { exit: 0 },
    });
    expect(res.status).toBe(1);
    expect(canceledRuns(res.calls)).toEqual([NEW_RUN]);
    expect(watchedRun(res.calls)).toBeNull();
    expect(res.summary).toContain("NADA se liberó");
  });

  it("fallo del run PROPIO: la ventana registra el fallo y la recuperación del runbook", () => {
    const res = runScript({
      [DISPATCH_KEY]: dispatchPrints(NEW_RUN),
      [viewKey(NEW_RUN)]: viewRun(NEW_RUN, "completed"),
      [watchKey(NEW_RUN)]: { err: `Run CI (${NEW_RUN}) failed`, exit: 1 },
    });
    expect(res.status).toBe(1);
    expect(res.summary).toContain("NO se liberó");
    expect(res.summary).toContain("runbook-release-window.md");
  });

  it("sin URL en la salida del despacho: falla cerrado (nunca vuelve a run list como fallback)", () => {
    const res = runScript({
      [DISPATCH_KEY]: { out: "✓ Created workflow (no URL available)" },
      "run list --workflow=ci.yml --event workflow_dispatch --limit 3 --json databaseId,headSha,status": {
        out: JSON.stringify([{ databaseId: Number(OLD_FAILED_RUN), headSha: FROZEN_SHA, status: "completed" }]),
      },
      [watchKey(OLD_FAILED_RUN)]: { exit: 0 },
    });
    expect(res.status).toBe(1);
    expect(watchedRun(res.calls)).toBeNull();
    expect(res.calls.some((args) => args[0] === "run" && args[1] === "list")).toBe(false);
    expect(res.summary).toContain("NADA se liberó");
  });

  it("URL ambigua (dos runs): falla cerrado sin elegir", () => {
    const res = runScript({
      [DISPATCH_KEY]: {
        out: `https://github.com/imalvaroglez/store-os/actions/runs/111\nhttps://github.com/imalvaroglez/store-os/actions/runs/222`,
      },
    });
    expect(res.status).toBe(1);
    expect(watchedRun(res.calls)).toBeNull();
  });

  it("URL de OTRO repositorio no cuenta: falla cerrado", () => {
    const res = runScript({
      [DISPATCH_KEY]: { out: `https://github.com/otra/org/actions/runs/${NEW_RUN}` },
    });
    expect(res.status).toBe(1);
    expect(watchedRun(res.calls)).toBeNull();
  });

  it("el despacho mismo falla (gh ≠ 0): falla cerrado sin vigilas", () => {
    const res = runScript({
      [DISPATCH_KEY]: { err: "gh: GraphQL error", exit: 1 },
    });
    expect(res.status).toBe(1);
    expect(watchedRun(res.calls)).toBeNull();
    expect(res.summary).toContain("NADA se liberó");
  });
});

describe("#565 estructura de release-window.yml (gates sin cambios)", () => {
  it("el paso de despacho invoca el script testeable y conserva sus condiciones", () => {
    expect(WORKFLOW).toContain("node scripts/release-window-dispatch.mjs");
    const dispatchIf = WORKFLOW.match(/id: dispatch\n\s+if: [^\n]+/);
    expect(dispatchIf).not.toBeNull();
    expect(dispatchIf![0]).toContain("steps.candidate.outputs.skip_reason == ''");
    expect(dispatchIf![0]).toContain("inputs.dry_run != true");
  });

  it("la lógica de correlación ya no vive inline en el yml (una sola fuente de verdad)", () => {
    // The old defect was `run list … jq -r '.[0]…'` INSIDE the workflow.
    expect(WORKFLOW).not.toMatch(/run list[^\n]*workflow=ci\.yml/);
    expect(WORKFLOW).not.toContain("gh run watch");
  });

  it("el release guard, la verificación de versión y el orden de tags siguen vigentes", () => {
    expect(WORKFLOW).toContain("check-release.cjs --probe-url https://store-os-alpha.vercel.app");
    const verifyIdx = WORKFLOW.indexOf("Verificar producción sirve la versión del candidato");
    const tagsIdx = WORKFLOW.indexOf("Trazabilidad — tag release/<version> y release/last");
    expect(verifyIdx).toBeGreaterThan(-1);
    expect(tagsIdx).toBeGreaterThan(verifyIdx); // verify BEFORE tagging
    expect(WORKFLOW).toContain('git tag -f "release/$VERSION" "$SHA"');
    expect(WORKFLOW).toContain("git push -f origin");
  });

  it("el dry-run no despacha ni taggea; la concurrencia única se conserva", () => {
    const dryRunIf = WORKFLOW.match(/name: Dry-run[^\n]*\n\s+if: [^\n]+/);
    expect(dryRunIf).not.toBeNull();
    expect(dryRunIf![0]).toContain("inputs.dry_run == true");
    expect(WORKFLOW).toContain("group: release-window");
    expect(WORKFLOW).toContain("cancel-in-progress: false");
  });
});
