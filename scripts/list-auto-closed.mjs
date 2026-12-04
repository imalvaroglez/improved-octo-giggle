#!/usr/bin/env node
// #694: auditoría de cierres automáticos (reconciliación, uso manual del
// coordinador/Release con `gh` autenticado).
//   node scripts/list-auto-closed.mjs --repo owner/nombre --since 2026-11-25 [--release-tag vX.Y.Z]
// Recorre las historias CERRADAS desde --since y pregunta a GitHub por su
// fuente autoritativa de cierre (`closedByPullRequestsReferences`: no depende
// del cuerpo vigente del PR). Para cada merge comprueba si un release sirve
// ese SHA (compare identical/behind). Falla cerrado: ante un error de red,
// ausencia de releases o fecha inválida termina con mensaje claro y no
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

const tag = argValue("release-tag") ?? gh(["api", `repos/${repo}/releases/latest`, "--jq", ".tag_name"]);
if (!tag) {
  fail(`El repositorio ${repo} no tiene releases: no hay publicación con la que respaldar cierres.`);
}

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
        closedByPullRequestsReferences(last: 5) {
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
  const page = data.data.repository.issues;
  for (const issue of page.nodes) {
    if (Date.parse(issue.closedAt) < sinceMs) continue; // fuera de ventana
    for (const pr of issue.closedByPullRequestsReferences.nodes) {
      if (pr.mergedAt === null || pr.mergeCommit === null) continue; // PR sin integrar
      closures.push({
        issue: issue.number,
        pr: pr.number,
        mergedAt: pr.mergedAt,
        mergeSha: pr.mergeCommit.oid,
      });
    }
  }
  // Corte temprano: ordenada por updatedAt descendente y updatedAt ≥ closedAt;
  // si la más antigua cayó bajo la ventana, ningún cierre posterior aplica.
  const oldest = page.nodes[page.nodes.length - 1]?.updatedAt;
  if (!page.pageInfo.hasNextPage || (oldest && Date.parse(oldest) < sinceMs)) break;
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
  const status = ghRestJson(`repos/${repo}/compare/${tag}...${closure.mergeSha}`).status;
  releaseFor[closure.mergeSha] =
    status === "identical" || status === "behind" ? tag : null;
}

const { suspected, backed } = classifyClosures({ closures, releaseFor });
for (const entry of backed) {
  console.log(
    `✓ #${entry.issue} cerrada por PR #${entry.pr} con publicación ${entry.release} que sirve ${entry.mergeSha.slice(0, 8)}.`
  );
}
if (suspected.length === 0) {
  console.log(`Sin historias cerradas sin evidencia desde ${since}.`);
  process.exit(0);
}
for (const entry of suspected) {
  console.log(
    `✗ #${entry.issue} cerrada por PR #${entry.pr} (${entry.mergedAt}) sin release que sirva ${entry.mergeSha.slice(0, 8)}.`
  );
}
console.log(
  "Corrige: reabre la historia, devuélvela a su columna del tablero y comenta el porqué citando el PR — conserva la trazabilidad."
);
process.exit(1);
