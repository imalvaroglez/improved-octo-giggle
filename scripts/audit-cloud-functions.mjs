#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import {
  assessInvokerPolicy,
  AUDIT_STATUSES,
  classifyReadError,
  compareEffectiveReports,
  normalizeEffectiveFunction,
  validateProjects,
} from "./audit-cloud-functions-core.mjs";

const ROOT = dirname(fileURLToPath(import.meta.url));
const contract = JSON.parse(readFileSync(join(ROOT, "functions-contract.json"), "utf8"));

function parseArgs(argv) {
  const projects = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--project" && argv[i + 1]) projects.push(argv[++i]);
    else {
      console.error("uso: node scripts/audit-cloud-functions.mjs [--project store-os-dev|store-os-f7cf8]...");
      process.exit(2);
    }
  }
  return validateProjects(projects, contract.projects);
}

function readGcloud(args) {
  try {
    const stdout = execFileSync("gcloud", args, {
      encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 90_000, maxBuffer: 16 * 1024 * 1024,
    });
    return { status: AUDIT_STATUSES.VERIFIED, value: JSON.parse(stdout) };
  } catch (error) {
    if (error instanceof SyntaxError) return { status: AUDIT_STATUSES.UNKNOWN, reason: "La API devolvió JSON incompleto o inválido." };
    const status = classifyReadError(error);
    const reason = status === AUDIT_STATUSES.INACCESSIBLE
      ? "La identidad actual no tiene permiso de lectura para este recurso."
      : status === AUDIT_STATUSES.ABSENT
        ? "El recurso no existe o no está visible en este proyecto."
        : "No se pudo completar la consulta de solo lectura.";
    return { status, reason };
  }
}

function classifyFunctionStatus(effective, invoker) {
  const statuses = [effective.status, invoker.status];
  if (statuses.includes(AUDIT_STATUSES.DIVERGENT)) return AUDIT_STATUSES.DIVERGENT;
  for (const status of [AUDIT_STATUSES.INACCESSIBLE, AUDIT_STATUSES.ABSENT, AUDIT_STATUSES.UNAVAILABLE, AUDIT_STATUSES.UNKNOWN]) {
    if (statuses.includes(status)) return status;
  }
  return AUDIT_STATUSES.VERIFIED;
}

function outsideDisposition(project, name) {
  const retained = contract.retainedFunctions.find((entry) => entry.name === name);
  if (retained) return { status: "retained", reason: retained.reason };
  const exception = contract.environmentExceptions.find((entry) => entry.project === project && entry.name === name);
  if (exception) return { status: "known-environment-difference", reason: exception.reason };
  return { status: "outside-contract", reason: "La función desplegada no está en el manifiesto activo." };
}

function auditProject(project) {
  const listing = readGcloud(["functions", "list", "--project", project, "--format=json"]);
  if (listing.status !== AUDIT_STATUSES.VERIFIED || !Array.isArray(listing.value)) {
    return { project, status: listing.status, reason: listing.reason || "El listado de Functions tiene un formato inesperado.", functions: {}, outsideContract: [] };
  }

  const byName = new Map();
  const duplicates = new Set();
  for (const record of listing.value) {
    if (typeof record.name !== "string" || !record.name.startsWith(`projects/${project}/locations/`)) continue;
    const name = record.name.split("/").at(-1);
    if (byName.has(name)) duplicates.add(name);
    else byName.set(name, record);
  }

  const functions = {};
  for (const name of contract.callables) {
    const record = byName.get(name);
    if (duplicates.has(name)) {
      functions[name] = {
        status: AUDIT_STATUSES.UNKNOWN,
        effective: { status: AUDIT_STATUSES.UNKNOWN, reason: "Hay más de un recurso con este nombre en distintas regiones." },
        invoker: { status: AUDIT_STATUSES.UNKNOWN, reason: "IAM no se consultó porque el recurso es ambiguo." },
      };
      continue;
    }
    if (!record) {
      functions[name] = {
        status: AUDIT_STATUSES.ABSENT,
        effective: { status: AUDIT_STATUSES.ABSENT, reason: "La función activa no aparece en el listado del proyecto." },
        invoker: { status: AUDIT_STATUSES.UNKNOWN, reason: "No se pudo consultar IAM porque el recurso no está disponible." },
      };
      continue;
    }

    const effective = normalizeEffectiveFunction(record, contract);
    const region = record.name.split("/")[3];
    const iamRead = effective.serviceName
      ? readGcloud(["run", "services", "get-iam-policy", effective.serviceName, "--project", project, "--region", region, "--format=json"])
      : { status: AUDIT_STATUSES.UNKNOWN, reason: "La respuesta de Functions no incluyó el servicio de Cloud Run." };
    const invoker = iamRead.status === AUDIT_STATUSES.VERIFIED
      ? assessInvokerPolicy(iamRead.value, contract.callableInvoker)
      : { status: iamRead.status, reason: iamRead.reason };
    functions[name] = { status: classifyFunctionStatus(effective, invoker), effective, invoker };
  }

  const outsideContract = [...byName.entries()]
    .filter(([name]) => !contract.callables.includes(name))
    .map(([name, record]) => ({
      name,
      region: record.name.split("/")[3] || null,
      generation: record.environment || null,
      ...outsideDisposition(project, name),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const statuses = Object.values(functions).map((entry) => entry.status);
  const status = statuses.includes(AUDIT_STATUSES.DIVERGENT) ? AUDIT_STATUSES.DIVERGENT
    : [AUDIT_STATUSES.INACCESSIBLE, AUDIT_STATUSES.ABSENT, AUDIT_STATUSES.UNAVAILABLE, AUDIT_STATUSES.UNKNOWN]
      .find((candidate) => statuses.includes(candidate)) || AUDIT_STATUSES.VERIFIED;
  return { project, observedAt: new Date().toISOString(), status, functions, outsideContract };
}

function isIncomplete(projectReport) {
  return [AUDIT_STATUSES.UNKNOWN, AUDIT_STATUSES.INACCESSIBLE, AUDIT_STATUSES.ABSENT, AUDIT_STATUSES.UNAVAILABLE]
    .includes(projectReport.status);
}

function main() {
  const projects = parseArgs(process.argv.slice(2));
  const reports = Object.fromEntries(projects.map((project) => [project, auditProject(project)]));
  const comparison = reports["store-os-dev"] && reports["store-os-f7cf8"]
    ? compareEffectiveReports(reports["store-os-dev"], reports["store-os-f7cf8"], contract.callables, contract.allowedDifferences)
    : [];
  const output = {
    schemaVersion: 1,
    observedAt: new Date().toISOString(),
    mode: "read-only",
    source: "Google Cloud Functions y Cloud Run IAM consultados con gcloud",
    projects: reports,
    comparison,
  };
  process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
  if (Object.values(reports).some(isIncomplete)) process.exitCode = 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
