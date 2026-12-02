#!/usr/bin/env node
// #565 — release-window dispatch step, extracted from release-window.yml so
// the retry contract is testable against a MOCKED gh (no network, no
// credentials, no real dispatch). Invoked by the workflow as:
//   node scripts/release-window-dispatch.mjs
// Env: GH_TOKEN (passthrough), FROZEN_SHA (the frozen candidate),
//      GITHUB_OUTPUT / GITHUB_STEP_SUMMARY (Actions files),
//      RELEASE_WINDOW_POLL_SECONDS (default 10) and
//      RELEASE_WINDOW_POLL_ATTEMPTS (default 30) — test knobs only.
//
// CONTRACT (issue #565, PO-approved): correlate the dispatch with the
// EXACT numeric run id of the URL printed by THIS `gh workflow run` — never
// by SHA and never by list position (`run list .[0]` once latched onto the
// PREVIOUS failed run of the same frozen SHA: the 2026-11-26 incident where
// a healthy retry was reported as failed). The frozen SHA stays a SAFETY
// CHECK on the run the id resolves to, not an identifier. Fail-closed on
// everything: missing/ambiguous URL, foreign-repo URL, id mismatch, SHA
// mismatch (canceling ONLY the own id), or poll deadline — in every failure
// the window watches nothing and releases nothing.
import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";

const EXPECTED_REPO = "imalvaroglez/store-os";
const FROZEN_SHA = process.env.FROZEN_SHA ?? "";
const POLL_SECONDS = Number(process.env.RELEASE_WINDOW_POLL_SECONDS ?? 10);
const POLL_ATTEMPTS = Number(process.env.RELEASE_WINDOW_POLL_ATTEMPTS ?? 30);
const RUN_URL_RE = new RegExp(`https://github\\.com/${EXPECTED_REPO}/actions/runs/(\\d+)`, "g");

function gh(args) {
  const res = spawnSync("gh", args, { encoding: "utf8", env: process.env });
  return { status: res.status, stdout: (res.stdout ?? "").trim(), stderr: (res.stderr ?? "").trim() };
}

function summary(line) {
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, line + "\n");
}

function output(key, value) {
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${key}=${value}\n`);
}

function failClosed(message) {
  summary(`### ✘ ${message} NADA se liberó.`);
  process.exit(1);
}

/** Exactly ONE own-repo run URL in the dispatch output, or fail closed. */
function extractRunId(dispatchOutput) {
  const ids = [...dispatchOutput.matchAll(RUN_URL_RE)].map((match) => match[1]);
  if (ids.length === 0) {
    failClosed(
      "El despacho no devolvió la URL de la corrida nueva (el CLI la imprime cuando está disponible). " +
        "Sin esa URL no hay forma no ambigua de identificar la corrida — no se usa `run list` como respaldo."
    );
  }
  if (ids.length > 1 || new Set(ids).size > 1) {
    failClosed("El despacho devolvió más de una URL de corrida; la identificación sería ambigua.");
  }
  return ids[0];
}

function main() {
  if (!FROZEN_SHA) failClosed("Falta el SHA congelado.");

  // 1) Dispatch by BRANCH (ci.yml deploy jobs require ref_name == 'main');
  //    the freeze is verified below against the run the URL resolves to.
  const dispatch = gh(["workflow", "run", "ci.yml", "--ref", "main", "-f", "release_production=true"]);
  if (dispatch.status !== 0) {
    failClosed(`El despacho de ci.yml falló: ${dispatch.stderr || dispatch.stdout}`);
  }
  const runId = extractRunId(`${dispatch.stdout}\n${dispatch.stderr}`);

  // 2) Poll THIS id until GitHub indexes it (fresh runs 404 briefly).
  let resolved = null;
  for (let attempt = 0; attempt < POLL_ATTEMPTS; attempt++) {
    const view = gh(["run", "view", runId, "--json", "databaseId,headSha,status"]);
    if (view.status === 0 && view.stdout) {
      let parsed;
      try {
        parsed = JSON.parse(view.stdout);
      } catch {
        parsed = null;
      }
      if (parsed && typeof parsed.databaseId === "number") {
        if (String(parsed.databaseId) !== runId) {
          failClosed(`La corrida ${runId} resolvió a un id distinto (${parsed.databaseId}); identificación inconsistente.`);
        }
        if (parsed.headSha !== FROZEN_SHA) {
          // The OWN id carries a different SHA: cancel ONLY this id (never a
          // run found by SHA or list position) and fail closed.
          if (parsed.status && parsed.status !== "completed") gh(["run", "cancel", runId]);
          failClosed(
            `main se movió tras el congelamiento (esperaba ${FROZEN_SHA.slice(0, 8)}, la corrida propia está en ${String(parsed.headSha).slice(0, 8)}). Corrida propia cancelada.`
          );
        }
        resolved = parsed;
        break;
      }
    }
    // 404 / not indexed yet / transient error: keep asking THIS id.
    if (POLL_SECONDS > 0) spawnSync("sleep", [String(POLL_SECONDS)]);
  }
  if (!resolved) {
    failClosed(
      `La corrida ${runId} (la de ESTE despacho) no apareció en ${POLL_ATTEMPTS} intentos. No se vigiló ni se canceló nada.`
    );
  }

  // 3) Watch the exact id; --exit-status decides the verdict.
  output("run_id", runId);
  summary(`- Dispatch: run ${runId} sobre el SHA congelado. Esperando gates…`);
  const watch = gh(["run", "watch", runId, "--exit-status", "--interval", "30"]);
  if (watch.status !== 0) {
    summary(`### ✘ Un gate del run ${runId} falló — NO se liberó (fail-closed). Recuperación: docs/runbook-release-window.md`);
    process.exit(1);
  }
  process.exit(0);
}

main();
