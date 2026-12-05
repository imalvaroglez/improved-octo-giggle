// Vitest can import plain .mjs — the closing-reference guard's contract lives
// here. #694: integrar un PR de producto jamás cierra la historia que toca;
// la guardia detecta referencias de autocierre y enseña a corregirlas con
// "Refs #N" (conserva el vínculo, no cierra).
import { afterEach, describe, expect, it } from "vitest";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  classifyClosures,
  closingRefsInText,
  findClosingRefs,
  fixSuggestion,
} from "./closing-refs-lib.mjs";

const REPO = "imalvaroglez/store-os";
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tempDirs = [];

afterEach(() => {
  for (const directory of tempDirs.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function runAuditor(extraArgs = [], fakeEnv = {}) {
  const directory = mkdtempSync(path.join(tmpdir(), "list-auto-closed-"));
  tempDirs.push(directory);
  const callsPath = path.join(directory, "calls.jsonl");
  const fakeGh = path.join(directory, "gh");
  writeFileSync(fakeGh, `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(callsPath)}, JSON.stringify(args) + "\\n");
if (args[0] === "api" && args[1] === "graphql") {
  const query = args.find((arg) => arg.startsWith("query="))?.slice(6) ?? "";
  const issue = { number: 694, closedAt: "2026-12-04T12:00:00Z", updatedAt: "2026-12-04T12:00:00Z" };
  if (!query.includes("includeClosedPrs: true")) {
    issue.closedByPullRequestsReferences = { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] };
  } else if (query.includes("after: \\\"refs-next\\\"")) {
    issue.closedByPullRequestsReferences = { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [
      { number: 735, mergedAt: "2026-12-04T11:00:00Z", mergeCommit: { oid: "bb22" } }
    ] };
    process.stdout.write(JSON.stringify({ data: { repository: { issue } } }));
    process.exit(0);
  } else {
    issue.closedByPullRequestsReferences = { pageInfo: {
      hasNextPage: true,
      endCursor: process.env.FAKE_GH_MISSING_CURSOR ? null : "refs-next"
    }, nodes: [
      { number: 734, mergedAt: "2026-12-04T10:00:00Z", mergeCommit: { oid: "aa11" } }
    ] };
  }
  process.stdout.write(JSON.stringify({ data: { repository: { issues: {
    pageInfo: { hasNextPage: false, endCursor: null }, nodes: [issue]
  } } } }));
  process.exit(0);
}
if (args[0] === "api" && args[1]?.includes("/compare/")) {
  process.stdout.write(JSON.stringify({ status: "behind" }));
  process.exit(0);
}
if (args[0] === "api" && args[1]?.endsWith("/git/ref/tags/release/last")) {
  process.stdout.write(JSON.stringify({ object: { type: "commit", sha: "release-sha" } }));
  process.exit(0);
}
if (args[0] === "api" && args[1]?.includes("/releases/latest")) {
  process.stdout.write(JSON.stringify({ tag_name: "release/last" }));
  process.exit(0);
}
process.stderr.write("unexpected gh invocation: " + args.join(" "));
process.exit(9);
`);
  chmodSync(fakeGh, 0o755);
  const result = spawnSync(process.execPath, [
    path.join(repoRoot, "scripts/list-auto-closed.mjs"),
    "--repo", "owner/repo", "--since", "2026-12-01", ...extraArgs,
  ], { encoding: "utf8", env: { ...process.env, ...fakeEnv, PATH: `${directory}:${process.env.PATH}` } });
  let calls = [];
  try { calls = readFileSync(callsPath, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)); } catch {}
  return { ...result, calls };
}

describe("PR guard workflow triggers", () => {
  it("re-evaluates the gate when the cierre-directo label is added or removed", () => {
    const workflow = readFileSync(new URL("../.github/workflows/pr-guards.yml", import.meta.url), "utf8");
    const pullRequest = workflow.match(/^  pull_request:\s*\n((?: {4}.*\n)*)/m)?.[1] ?? "";
    const types = pullRequest.match(/^    types:\s*\[([^\]]+)\]/m)?.[1] ?? "";
    const events = types.split(",").map((event) => event.trim());

    expect(events).toContain("labeled");
    expect(events).toContain("unlabeled");
  });
});

describe("closingRefsInText — palabras y variantes que GitHub admite", () => {
  it.each([
    ["Closes #665", [665]],
    ["close #665", [665]],
    ["closed #665", [665]],
    ["Fixes #12", [12]],
    ["fix #12", [12]],
    ["fixed #12", [12]],
    ["Resolve #7", [7]],
    ["resolves #7", [7]],
    ["resolved #7", [7]],
    ["RESOLVES #7", [7]],
    ["Closes GH-7", [7]],
    ["closes gh-#7", [7]],
    // Forma documentada con dos puntos (fixture PR #720: SÍ enlaza a cierre).
    ["Closes: #665", [665]],
    ["CLOSES: #665", [665]],
    ["closes:#665", [665]],
    // NBSP como separador: fail-closed (comportamiento de GitHub no verificado).
    ["closes\u00A0#9", [9]],
  ])("%s → [%s]", (text, expected) => {
    expect(closingRefsInText(text, REPO).numbers).toEqual(expected);
  });

  it("un salto de línea entre la palabra y la referencia NO cierra (verificado en fixture #720)", () => {
    expect(closingRefsInText("Closes\n#668", REPO).numbers).toEqual([]);
  });

  it("lista de números tras la palabra: Closes #1, #2 and #3 cierra las tres", () => {
    expect(closingRefsInText("Closes #1, #2 and #3", REPO).numbers).toEqual([1, 2, 3]);
  });

  it("la lista no crece más allá de lo contiguo: un Refs posterior queda fuera", () => {
    // Regresión del smoke: un exec global tragaba «Refs #700» tras párrafos.
    expect(closingRefsInText("Closes #665\n\nAvanza otra cosa.\n\nRefs #700", REPO).numbers).toEqual([665]);
  });

  it("lista mixta: tras una referencia calificada ajena, la cola simple del propio repo sí cierra", () => {
    expect(closingRefsInText("Closes other/repo#5, #6", REPO).numbers).toEqual([6]);
  });

  it("referencia calificada del MISMO repositorio aplica", () => {
    expect(closingRefsInText(`Fixes ${REPO}#5`, REPO).numbers).toEqual([5]);
  });

  it("URL completa a /issues/ del MISMO repositorio aplica", () => {
    expect(closingRefsInText(`Resolved https://github.com/${REPO}/issues/9`, REPO).numbers).toEqual([9]);
  });

  it("referencia calificada y URL de OTRO repositorio NO aplican", () => {
    expect(closingRefsInText("Closes other/repo#5", REPO).numbers).toEqual([]);
    expect(closingRefsInText("Fixes https://github.com/other/repo/issues/5", REPO).numbers).toEqual([]);
  });

  it("Refs #N y texto sin número no son cierres", () => {
    expect(closingRefsInText("Refs #665", REPO).numbers).toEqual([]);
    expect(closingRefsInText("Esto closes el ciclo del reporte", REPO).numbers).toEqual([]);
    expect(closingRefsInText("El arreglo fixea la fuga detectada", REPO).numbers).toEqual([]);
  });

  it("bloques de código en el cuerpo se tratan como inertes", () => {
    const body = "Texto\n```sh\ngh close #999\n```\nRefs #100";
    expect(closingRefsInText(body, REPO).numbers).toEqual([]);
  });

  it("el hallazgo conserva la palabra y el fragmento para corregir", () => {
    const hit = closingRefsInText("Arreglo el cobro. Closes #665 y avanzamos", REPO);
    expect(hit.keyword).toMatch(/closes/i);
    expect(hit.snippet).toContain("Closes #665");
  });
});

describe("findClosingRefs — título, cuerpo y mensajes de commit", () => {
  it("marca la fuente de cada hallazgo (título / cuerpo / commit)", () => {
    const findings = findClosingRefs({
      repo: REPO,
      title: "Fixes #10",
      body: "Detalle.\n\nCloses #11",
      commits: [{ sha: "abc12345", message: "fix(#12): algo\n\nFixes #12" }],
    });
    expect(findings.map((f) => f.source)).toEqual([
      "título del PR",
      "cuerpo del PR",
      'commit "abc12345"',
    ]);
    expect(findings.flatMap((f) => f.numbers).sort((a, b) => a - b)).toEqual([10, 11, 12]);
  });

  it("sin referencias de cierre no hay hallazgos", () => {
    expect(findClosingRefs({ repo: REPO, title: "fix(#665): cobro", body: "Refs #665", commits: [] })).toEqual([]);
  });
});

describe("fixSuggestion — cómo corregir preservando el vínculo", () => {
  it("propone Refs con los mismos números y explica quién cierra", () => {
    const [finding] = findClosingRefs({ repo: REPO, body: "Closes #665, #668", commits: [] });
    const fix = fixSuggestion(finding);
    expect(fix).toContain("Refs #665, #668");
    expect(fix).toMatch(/Refs #665, #668/);
    expect(fix).toMatch(/Release/i);
    expect(fix).toMatch(/Status anterior.*En progreso/i);
  });
});

describe("classifyClosures — reconciliación de cierres automáticos (#694)", () => {
  const closure = (overrides) => ({
    issue: 665,
    pr: 676,
    mergedAt: "2026-11-27T10:00:00Z",
    mergeSha: "aa11",
    ...overrides,
  });

  it("historia cerrada por PR SIN release que sirva el merge → sospechosa", () => {
    const report = classifyClosures({
      closures: [closure()],
      releaseFor: { aa11: null },
    });
    expect(report.suspected).toEqual([
      { issue: 665, pr: 676, mergedAt: "2026-11-27T10:00:00Z", mergeSha: "aa11", release: null },
    ]);
    expect(report.backed).toEqual([]);
  });

  it("historia cerrada por un merge ya servido por un release → respaldada", () => {
    const report = classifyClosures({
      closures: [closure()],
      releaseFor: { aa11: "v1.27.0" },
    });
    expect(report.suspected).toEqual([]);
    expect(report.backed[0]).toMatchObject({ issue: 665, release: "v1.27.0" });
  });

  it("cada cierre se clasifica por su propio merge SHA", () => {
    const report = classifyClosures({
      closures: [closure(), closure({ issue: 668, pr: 677, mergeSha: "bb22" })],
      releaseFor: { aa11: "v1.27.0" },
    });
    expect(report.suspected.map((s) => s.issue)).toEqual([668]);
    expect(report.backed.map((b) => b.issue)).toEqual([665]);
  });
});

describe("list-auto-closed: evidencia completa de cierres", () => {
  it("incluye PRs ya cerrados al consultar la fuente autoritativa de GitHub", () => {
    const result = runAuditor();
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("cierres por PR en ventana: 2");
    const graphQuery = result.calls.find((args) => args[1] === "graphql")
      ?.find((arg) => arg.startsWith("query=")) ?? "";
    expect(graphQuery).toContain("includeClosedPrs: true");
    expect(result.stdout).toContain("no valida criterios de aceptación por historia");
    expect(result.calls.some((args) => args[1]?.endsWith("/git/ref/tags/release/last"))).toBe(true);
    expect(result.calls.some((args) => args[1]?.includes("/releases/latest"))).toBe(false);
  });

  it("recorre todas las páginas de PRs que cerraron cada historia", () => {
    const result = runAuditor(["--release-tag", "release/last"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("cierres por PR en ventana: 2");
    expect(result.calls.filter((args) => args[1] === "graphql")).toHaveLength(2);
  });

  it("rechaza main como sustituto de evidencia de release", () => {
    const result = runAuditor(["--release-tag", "main"]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/release\/last|tag de release/i);
    expect(result.calls.some((args) => args[1] === "graphql")).toBe(false);
  });

  it("falla cerrado si GitHub anuncia más referencias pero no entrega cursor", () => {
    const result = runAuditor(["--release-tag", "release/last"], { FAKE_GH_MISSING_CURSOR: "1" });
    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(/sin cursor/);
  });
});
