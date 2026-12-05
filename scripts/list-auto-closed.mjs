#!/usr/bin/env node
// #694: auditoría de cierres automáticos (reconciliación, uso manual del
// coordinador/Release con `gh` autenticado).
//   node scripts/list-auto-closed.mjs --repo owner/nombre --since 2026-11-25 [--release-tag release/last]
// Recorre las historias CERRADAS desde --since y pregunta a GitHub por su
// fuente autoritativa de cierre (`closedByPullRequestsReferences`: no depende
// del cuerpo vigente del PR), incluyendo PRs cerrados y todas sus páginas.
// Comprueba únicamente si el tag `release/last` incluye ese SHA. El tag lo
// escribe release-window después de verificar la versión servida; esta CLI
// no valida criterios de aceptación por historia. Falla cerrado: ante un error de red,
// ausencia de `release/last` o fecha inválida termina con mensaje claro y no
// afirma resultado parcial. Las sospechosas se corrigen reabriendo la
// historia, devolviéndola a su columna del tablero y comentando la causa
// citando el PR — sin perder la trazabilidad.

import { execFileSync } from "node:child_process";
import { classifyClosures } from "./closing-refs-lib.mjs";

function argValue(name) {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? undefined : process.argv[index + 1];
}

function fail(message) {
  console.error(message);
  process.exit(2);
}

function gh(args) {
  try {
    return execFileSync("gh", args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }).trim();
  } catch (error) {
    fail(`gh ${args.slice(0, 3).join(" ")}… falló: ${error.message.split("\n")[0]}`);
  }
}

function ghRestJson(pathname) {
  return JSON.parse(gh(["api", pathname]));
}

const repo = argValue("repo");
const since = argValue("since");
if (!repo?.includes("/") || !since) {
  fail("Se requiere --repo owner/nombre y --since AAAA-MM-DD.");
}
if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
  fail(`--repo inválido: ${repo}`);
}
const sinceMs = Date.parse(`${since}T00:00:00Z`);
if (Number.isNaN(sinceMs)) {
  fail(`--since inválido: ${since} (se espera AAAA-MM-DD).`);
}
const [owner, name] = repo.split("/");

const tag = argValue("release-tag") ?? "release/last";
if (tag !== "release/last") {
  fail("--release-tag debe ser release/last; main y los tags arbitrarios no prueban un release verificado.");
}
const releaseRef = ghRestJson(`repos/${repo}/git/ref/tags/${tag}`);
if (releaseRef?.object?.type !== "commit" || typeof releaseRef.object.sha !== "string") {
  fail(`No existe la referencia ${tag}; no se afirma que los cierres estén publicados.`);
}
const releaseSha = releaseRef.object.sha;

// Historias cerradas, paginado completo con cursor. IssueOrderField no ofrece
// CLOSED_AT: se ordena por UPDATED_AT (siempre ≥ closedAt) y el corte
// temprano por updatedAt no puede perder cierres dentro de la ventana.
const ISSUES_QUERY = (cursorArg) => `query {
  repository(owner: "${owner}", name: "${name}") {
    issues(first: 100${cursorArg ? `, after: "${cursorArg}"` : ""}, states: CLOSED, orderBy: { field: UPDATED_AT, direction: DESC }) {
      pageInfo { hasNextPage endCursor }
      nodes {
        number
        closedAt
        updatedAt
        closedByPullRequestsReferences(first: 100, includeClosedPrs: true) {
          pageInfo { hasNextPage endCursor }
          nodes { number mergedAt mergeCommit { oid } }
        }
      }
    }
  }
}`;

const closures = [];
let cursor = null;
for (;;) {
  const raw = gh(["api", "graphql", "-f", `query=${ISSUES_QUERY(cursor)}`]);
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    fail("La respuesta GraphQL no es JSON legible; no se afirma ningún resultado.");
  }
  if (data.errors?.length > 0) {
    fail(`GraphQL rechazó la consulta: ${data.errors[0].message}`);
  }
  const page = data.data?.repository?.issues;
  if (!page?.pageInfo || !Array.isArray(page.nodes)) {
    fail("GitHub no devolvió la página de historias cerradas; no se afirma resultado parcial.");
  }
  for (const issue of page.nodes) {
    if (Date.parse(issue.closedAt) < sinceMs) continue; // fuera de ventana
    let referencePage = issue.closedByPullRequestsReferences;
    if (!referencePage?.pageInfo || !Array.isArray(referencePage.nodes)) {
      fail(`GitHub no devolvió los PRs cerradores de #${issue.number}; no se afirma resultado parcial.`);
    }
    for (;;) {
      for (const pr of referencePage.nodes) {
        if (pr.mergedAt === null || pr.mergeCommit === null) continue; // PR sin integrar
        closures.push({ issue: issue.number, pr: pr.number, mergedAt: pr.mergedAt, mergeSha: pr.mergeCommit.oid });
      }
      if (!referencePage.pageInfo.hasNextPage) break;
      if (typeof referencePage.pageInfo.endCursor !== "string" || referencePage.pageInfo.endCursor.length === 0) {
        fail(`GitHub indicó más PRs cerradores para #${issue.number} sin cursor; no se afirma resultado parcial.`);
      }
      const referenceQuery = `query {
        repository(owner: "${owner}", name: "${name}") {
          issue(number: ${issue.number}) {
            closedByPullRequestsReferences(first: 100, after: ${JSON.stringify(referencePage.pageInfo.endCursor)}, includeClosedPrs: true) {
              pageInfo { hasNextPage endCursor }
              nodes { number mergedAt mergeCommit { oid } }
            }
          }
        }
      }`;
      let referenceData;
      try {
        referenceData = JSON.parse(gh(["api", "graphql", "-f", `query=${referenceQuery}`]));
      } catch {
        fail("La respuesta GraphQL de referencias no es JSON legible; no se afirma resultado parcial.");
      }
      if (referenceData.errors?.length > 0) {
        fail(`GraphQL rechazó la página de referencias: ${referenceData.errors[0].message}`);
      }
      referencePage = referenceData.data?.repository?.issue?.closedByPullRequestsReferences;
      if (!referencePage?.pageInfo || !Array.isArray(referencePage.nodes)) {
        fail(`GitHub no devolvió la página de PRs cerradores de #${issue.number}; no se afirma resultado parcial.`);
      }
    }
  }
  // Corte temprano: ordenada por updatedAt descendente y updatedAt ≥ closedAt;
  // si la más antigua cayó bajo la ventana, ningún cierre posterior aplica.
  const oldest = page.nodes[page.nodes.length - 1]?.updatedAt;
  if (!page.pageInfo.hasNextPage || (oldest && Date.parse(oldest) < sinceMs)) break;
  if (typeof page.pageInfo.endCursor !== "string" || page.pageInfo.endCursor.length === 0) {
    fail("GitHub indicó más historias cerradas sin cursor; no se afirma resultado parcial.");
  }
  cursor = page.pageInfo.endCursor;
}

if (closures.length === 0) {
  console.log(`Sin historias cerradas por PR desde ${since}.`);
  process.exit(0);
}

console.log(`Release de referencia: ${tag} · cierres por PR en ventana: ${closures.length}`);
const releaseFor = {};
for (const closure of [...new Map(closures.map((c) => [c.mergeSha, c])).values()]) {
  // identical/behind = el tag sirve el merge; ahead/diverged = no.
  const status = ghRestJson(`repos/${repo}/compare/${releaseSha}...${closure.mergeSha}`).status;
  releaseFor[closure.mergeSha] =
    status === "identical" || status === "behind" ? tag : null;
}

const { suspected, backed } = classifyClosures({ closures, releaseFor });
for (const entry of backed) {
  console.log(
    `✓ #${entry.issue} cerrada por PR #${entry.pr}: el merge ${entry.mergeSha.slice(0, 8)} está incluido en ${entry.release}.`
  );
}
if (suspected.length === 0) {
  console.log(`Todos los SHA de cierre están incluidos en ${tag}. Este chequeo no valida criterios de aceptación por historia.`);
  process.exit(0);
}
for (const entry of suspected) {
  console.log(
    `✗ #${entry.issue} cerrada por PR #${entry.pr} (${entry.mergedAt}) sin release que sirva ${entry.mergeSha.slice(0, 8)}.`
  );
}
console.log(
  "Corrige: reabre la historia, restaura el Status anterior del Project #1 (si se desconoce, En progreso) y comenta el motivo citando el PR — conserva la trazabilidad."
);
process.exit(1);
