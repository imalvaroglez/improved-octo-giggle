#!/usr/bin/env node
// #693 — pure, fail-closed production release evidence gate. This verifier
// consumes metadata only; it never contacts Firebase or reads backup contents.
import { readFileSync } from "node:fs";
import { createPublicKey, verify as verifySignature } from "node:crypto";

const SHA256 = /^[0-9a-f]{64}$/i;
const COMMIT = /^[0-9a-f]{40}$/i;

function iso(value) {
  const time = Date.parse(value ?? "");
  return Number.isFinite(time) ? time : null;
}

function verifyIntegrity(integrity) {
  if (!integrity || typeof integrity !== "object") return false;
  if (integrity.sha256 !== undefined && integrity.sha256 !== null) {
    return SHA256.test(integrity.sha256) && integrity.independentAvailabilityCheck === true;
  }
  const managedProof = typeof integrity.immutableId === "string" && integrity.immutableId.length > 0
    && typeof integrity.evidence === "string" && integrity.evidence.length > 0
    && integrity.independentAvailabilityCheck === true;
  return managedProof;
}

function verifySignatureRecord(record, publicKey) {
  try {
    if (typeof publicKey !== "string" || !publicKey.trim() || typeof record?.signature !== "string") return false;
    return verifySignature(null, Buffer.from(canonical(record)), createPublicKey(publicKey), Buffer.from(record.signature, "base64"));
  } catch {
    return false;
  }
}

function verifyException(exception, component, candidateSha, releaseWindow, runId, runAttempt, now, poPublicKey) {
  return verifySignatureRecord(exception, poPublicKey)
    && exception?.authorizedBy === "PO"
    && exception.component === component
    && exception.candidateSha === candidateSha
    && exception.releaseWindow === releaseWindow
    && String(exception.runId) === String(runId)
    && String(exception.runAttempt) === String(runAttempt)
    && typeof exception.reason === "string" && exception.reason.trim().length > 0
    && (iso(exception.expiresAt) ?? 0) > now;
}

function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).filter((key) => key !== "signature").sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/**
 * @param {unknown} raw parsed evidence object
 * @param {{candidateSha:string,releaseWindow:string,now?:number}} context
 * @returns {{ok:boolean,reasons:string[]}}
 */
export function evaluateEvidence(raw, { candidateSha, releaseWindow, runId, runAttempt, now = Date.now(), publicKey, poPublicKey }) {
  const reasons = [];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, reasons: ["comprobante ausente o inválido"] };
  const evidence = raw;
  if (evidence.exceptions !== undefined && !Array.isArray(evidence.exceptions)) reasons.push("lista de excepciones inválida");
  if (!verifySignatureRecord(evidence, publicKey)) reasons.push("firma de custodio independiente ausente o no verificable");
  if (evidence.version !== 1) reasons.push("versión de contrato de evidencia desconocida");
  if (!COMMIT.test(candidateSha ?? "")) reasons.push("SHA del candidato ausente o inválido");
  if (!releaseWindow) reasons.push("identidad de ventana ausente");
  if (!/^\d+$/.test(String(runId ?? "")) || !/^\d+$/.test(String(runAttempt ?? ""))) reasons.push("identidad única de ejecución ausente");
  if (evidence.candidateSha && evidence.candidateSha !== candidateSha) reasons.push("SHA del comprobante no coincide con el candidato");
  if (evidence.releaseWindow && evidence.releaseWindow !== releaseWindow) reasons.push("ventana del comprobante no coincide con esta ejecución");
  const createdAt = iso(evidence.createdAt);
  if (createdAt === null || createdAt > now || now - createdAt > 36 * 60 * 60 * 1000) reasons.push("comprobante ausente, futuro o con más de 36 horas");

  const custody = evidence.custody;
  if (custody?.protected !== true || custody?.independentRecoveryCheck !== true
    || !custody.custodian || !custody.releaseSession || custody.custodian === custody.releaseSession) {
    reasons.push("custodia o comprobación independiente de recuperación no acreditada");
  }

  const components = evidence.components ?? {};
  const failedComponents = [];
  for (const name of ["firestore", "auth", "storage"]) {
    const item = components[name];
    let valid = !!item && item.strategyApproved === true && typeof item.strategyId === "string" && !!item.strategyId
      && typeof item.backupId === "string" && !!item.backupId;
    const maxAge = name === "firestore" ? 36 : item?.freshnessMaxAgeHours;
    const backupAt = iso(item?.backupAt);
    const backupAgeHours = backupAt === null ? Infinity : (now - backupAt) / (60 * 60 * 1000);
    valid &&= backupAgeHours >= 0 && Number.isFinite(maxAge) && maxAge > 0 && backupAgeHours <= maxAge;
    const restoreVerifiedAt = iso(item?.restoreVerifiedAt);
    valid &&= restoreVerifiedAt !== null && restoreVerifiedAt <= now;
    valid &&= item?.restoreIsolated === true && typeof item?.restoreTargetId === "string" && !!item.restoreTargetId
      && typeof item?.restoreEvidence === "string" && !!item.restoreEvidence;
    if (name === "firestore") {
      valid &&= item?.schedule?.cadence === "daily" && item.schedule.lastRunSucceeded === true;
    }
    valid &&= verifyIntegrity(item?.integrity);
    if (!valid) failedComponents.push(name);
  }

  const periodic = evidence.periodicRestoreValidation ?? {};
  const failedPeriodic = [];
  for (const name of ["firestore", "auth", "storage"]) {
    const validation = periodic[name];
    const verifiedAt = iso(validation?.verifiedAt);
    const dueAt = iso(validation?.nextDueAt);
    const cadenceValid = verifiedAt !== null && verifiedAt <= now && dueAt !== null && dueAt > verifiedAt
      && dueAt - verifiedAt <= 30 * 24 * 60 * 60 * 1000 && dueAt > now;
    const evidenceValid = typeof validation?.evidenceRef === "string" && validation.evidenceRef.trim().length > 0;
    if (!cadenceValid || !evidenceValid) failedPeriodic.push(name);
  }
  if (failedPeriodic.length) reasons.push(`validación periódica de restauración vencida/ausente (máximo 30 días): ${failedPeriodic.join(", ")}`);

  for (const name of failedComponents) {
    const exception = (Array.isArray(evidence.exceptions) ? evidence.exceptions : [])
      .some((entry) => verifyException(entry, name, candidateSha, releaseWindow, runId, runAttempt, now, poPublicKey));
    if (!exception) reasons.push(`${name}: respaldo, frescura, estrategia, integridad o restauración inicial sin evidencia válida`);
  }
  return { ok: reasons.length === 0, reasons };
}

function main() {
  const candidateSha = process.env.STOREOS_CANDIDATE_SHA ?? process.env.GITHUB_SHA;
  const releaseWindow = process.env.STOREOS_RELEASE_WINDOW;
  const runId = process.env.GITHUB_RUN_ID;
  const runAttempt = process.env.GITHUB_RUN_ATTEMPT;
  let evidence;
  try {
    const path = process.env.STOREOS_BACKUP_EVIDENCE_PATH;
    const encoded = process.env.STOREOS_BACKUP_EVIDENCE_JSON ?? (path ? readFileSync(path, "utf8") : "");
    if (!encoded) throw new Error("falta STOREOS_BACKUP_EVIDENCE_JSON o STOREOS_BACKUP_EVIDENCE_PATH");
    evidence = JSON.parse(encoded);
  } catch (error) {
    console.error(`BLOQUEADO antes de mutación productiva (SHA=${candidateSha ?? "ausente"}; ventana=${releaseWindow ?? "ausente"}; run_id=${runId ?? "ausente"}; run_attempt=${runAttempt ?? "ausente"}):`);
    console.error("- evidencia JSON ausente o ilegible. Responsable: custodio independiente de respaldos: validar el archivo/secret y emitir un comprobante íntegro; Release owner: mantener la corrida bloqueada hasta corregirlo.");
    process.exitCode = 1;
    return;
  }
  const result = evaluateEvidence(evidence, {
    candidateSha,
    releaseWindow,
    runId,
    runAttempt,
    publicKey: process.env.STOREOS_BACKUP_EVIDENCE_PUBLIC_KEY,
    poPublicKey: process.env.STOREOS_PO_EXCEPTION_PUBLIC_KEY,
  });
  if (!result.ok) {
    console.error(`BLOQUEADO antes de mutación productiva (SHA=${candidateSha ?? "ausente"}; ventana=${releaseWindow ?? "ausente"}; run_id=${process.env.GITHUB_RUN_ID ?? "ausente"}; run_attempt=${process.env.GITHUB_RUN_ATTEMPT ?? "ausente"}):`);
    for (const reason of result.reasons) {
      let owner = "Release owner: corrige la identidad de la ejecución y vuelve a despachar conforme al runbook.";
      if (/custodia|firma de custodio|comprobante|integridad|respaldo|restauración inicial/.test(reason)) owner = "Custodio independiente de respaldos: publica evidencia protegida, vigente e íntegra.";
      if (/estrategia/.test(reason)) owner = "PO: aprueba la estrategia; custodio independiente: acredita su evidencia.";
      if (/excepción/.test(reason)) owner = "PO: firma una excepción específica si procede; custodio: integra y vuelve a firmar el comprobante.";
      if (/validación periódica/.test(reason)) owner = "Custodio independiente de respaldos: completa la validación periódica; no admite excepción.";
      console.error(`- ${reason} Responsable: ${owner}`);
    }
    process.exitCode = 1;
    return;
  }
  console.log(`Evidencia sintáctica y contractual válida para SHA ${candidateSha}, ventana ${releaseWindow}.`);
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) main();
