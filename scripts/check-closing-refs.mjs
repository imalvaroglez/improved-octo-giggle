#!/usr/bin/env node
// #694: guardia de referencias de autocierre en PRs.
// Uso (workflow):
//   node scripts/check-closing-refs.mjs --repo owner/name \
//     --title-file title.txt --body-file body.txt --commits-file commits.ndjson [--allow]
// El archivo de commits es NDJSON: una línea {"sha","message"} por commit del PR
// (también acepta un arreglo JSON completo, útil en local).
// --allow se pasa cuando el PR lleva la etiqueta «cierre-directo» (entregable
// operativo verificado): la guardía avisa y no bloquea.

import { readFileSync } from "node:fs";
import { findClosingRefs, fixSuggestion } from "./closing-refs-lib.mjs";

function argValue(name) {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? undefined : process.argv[index + 1];
}

function readFileArg(name) {
  const path = argValue(name);
  if (path === undefined) return "";
  return readFileSync(path, "utf8");
}

function parseCommits(raw) {
  const text = raw.trim();
  if (text === "") return [];
  if (text.startsWith("[")) return JSON.parse(text);
  return text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line));
}

const repo = argValue("repo");
if (!repo || !repo.includes("/")) {
  console.error("Se requiere --repo owner/nombre.");
  process.exit(2);
}

const findings = findClosingRefs({
  repo,
  title: readFileArg("title-file"),
  body: readFileArg("body-file"),
  commits: parseCommits(readFileArg("commits-file")),
});
const allow = process.argv.includes("--allow");

if (findings.length === 0) {
  console.log("OK: sin referencias de autocierre (Refs #N preserva el vínculo).");
  process.exit(0);
}

for (const finding of findings) {
  const numbers = finding.numbers.map((n) => `#${n}`).join(", ");
  const message = `${finding.source}: «${finding.snippet}» cerraría ${numbers} al integrar. ${fixSuggestion(finding)}`;
  console.log(`::error title=Referencia de autocierre en ${finding.source}::${message}`);
  console.error(message);
}

if (allow) {
  console.log(
    "AVISO: el PR lleva «cierre-directo», así que esta referencia no bloquea. Verifica que el entregable esté acreditado antes de integrar."
  );
  process.exit(0);
}
console.error(
  "Bloqueado: corrige las referencias por «Refs #N». Solo Release cierra historias (LOOPS.md)."
);
process.exit(1);
