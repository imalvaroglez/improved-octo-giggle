#!/usr/bin/env node
// #694: auditoría de cierres automáticos (reconciliación, uso manual del
// coordinador/Release con `gh` autenticado).
//   node scripts/list-auto-closed.mjs --repo owner/nombre --since 2026-11-25 [--release-tag vX.Y.Z]
// Recorre los PRs integrados desde --since, detecta historias que cerraron
// por referencia y comprueba si un release sirve el SHA integrado. Las
// sospechosas se corrigen reabriendo la historia, devolviéndola a su columna
// del tablero y dejando el comentario de trazabilidad — sin perder el vínculo
// con el PR que la cerró.

import { execFileSync } from "node:child_process";
import { buildAutoCloseReport, findClosingRefs } from "./closing-refs-lib.mjs";

function argValue(name) {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? undefined : process.argv[index + 1];
}

function gh(endpoint, jq) {
  const args = ["api", endpoint];
  if (jq !== undefined) args.push("--jq", jq);
  return execFileSync("gh", args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }).trim();
}

function ghJson(endpoint) {
  return JSON.parse(
    execFileSync("gh", ["api", endpoint], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 })
  );
}

const repo = argValue("repo");
const since = argValue("since");
if (!repo?.includes("/") || !since) {
  console.error("Se requiere --repo owner/nombre y --since AAAA-MM-DD.");
  process.exit(2);
}
const sinceIso = new Date(`${since}T00:00:00Z`).toISOString();

// PRs integrados en la ventana (el listado trae título y cuerpo vigentes).
const pulls = ghJson(`repos/${repo}/pulls?state=closed&sort=updated&direction=desc&per_page=100`);
const merged = pulls
  .filter((p) => p.merged_at !== null && p.merged_at >= sinceIso)
  .map((p) => ({
    number: p.number,
    title: p.title,
    body: p.body,
    mergedAt: p.merged_at,
    mergeCommitSha: p.merge_commit_sha,
  }));
if (merged.length === 0) {
  console.log(`Sin PRs integrados desde ${since}.`);
  process.exit(0);
}

const tag = argValue("release-tag") ?? gh(`repos/${repo}/releases/latest`, ".tag_name");
console.log(`Release de referencia: ${tag} · PRs integrados: ${merged.length}`);

const issueStates = {};
const releaseFor = {};
for (const pr of merged) {
  pr.commits = ghJson(`repos/${repo}/pulls/${pr.number}/commits`).map((c) => ({
    sha: c.sha,
    message: c.commit.message,
  }));
  const numbers = [
    ...new Set(findClosingRefs({ repo, title: pr.title, body: pr.body, commits: pr.commits }).flatMap((f) => f.numbers)),
  ];
  for (const number of numbers) {
    if (issueStates[number] === undefined) {
      issueStates[number] = gh(`repos/${repo}/issues/${number}`, ".state");
    }
  }
  if (releaseFor[pr.mergeCommitSha] === undefined) {
    // identical/behind = el tag sirve el merge; ahead/diverged = no.
    const status = ghJson(
      `repos/${repo}/compare/${tag}...${pr.mergeCommitSha}`
    ).status;
    releaseFor[pr.mergeCommitSha] =
      status === "identical" || status === "behind" ? tag : null;
  }
}

const { suspected, backed } = buildAutoCloseReport({ repo, mergedPrs: merged, issueStates, releaseFor });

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
