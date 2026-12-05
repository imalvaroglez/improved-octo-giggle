import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { spawnSync } from "node:child_process";
import { evaluateEvidence } from "./check-production-backup-evidence.mjs";

const now = Date.parse("2026-12-04T18:00:00.000Z");
const sha = "a".repeat(40);
const keys = generateKeyPairSync("ed25519");
const poKeys = generateKeyPairSync("ed25519");
const publicKey = keys.publicKey.export({ type: "spki", format: "pem" }).toString();
const poPublicKey = poKeys.publicKey.export({ type: "spki", format: "pem" }).toString();
const component = (id, backupAgeHours = 1) => ({
  strategyApproved: true,
  strategyId: `${id}-approved-strategy`,
  backupId: id,
  backupAt: new Date(now - backupAgeHours * 60 * 60 * 1000).toISOString(),
  restoreVerifiedAt: "2026-12-01T18:00:00.000Z",
  restoreIsolated: true,
  restoreTargetId: `${id}-isolated-target`,
  restoreEvidence: `${id}-synthetic-restore-proof`,
  integrity: { immutableId: id, evidence: "provider-integrity-record", independentAvailabilityCheck: true },
  freshnessMaxAgeHours: 48,
});
const valid = () => ({
  version: 1,
  createdAt: "2026-12-04T17:00:00.000Z",
  custody: { protected: true, custodian: "backup-custodian", releaseSession: "release-run-123", independentRecoveryCheck: true },
  components: {
    firestore: { ...component("fs-1", 35), freshnessMaxAgeHours: 36, schedule: { cadence: "daily", lastRunSucceeded: true } },
    auth: component("auth-1"),
    storage: component("storage-1"),
  },
  periodicRestoreValidation: Object.fromEntries(["firestore", "auth", "storage"].map((name) => [name, { verifiedAt: "2026-11-20T18:00:00.000Z", nextDueAt: "2026-12-20T18:00:00.000Z", evidenceRef: `${name}-synthetic-periodic-proof` }])),
  exceptions: [],
});
const canonical = (value) => Array.isArray(value) ? `[${value.map(canonical).join(",")}]`
  : value && typeof value === "object"
    ? `{${Object.keys(value).filter((key) => key !== "signature").sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`
    : JSON.stringify(value);
const signed = (evidence) => ({
  ...evidence,
  signature: sign(null, Buffer.from(canonical(evidence)), keys.privateKey).toString("base64"),
});
const signedException = (exception) => ({
  ...exception,
  signature: sign(null, Buffer.from(canonical(exception)), poKeys.privateKey).toString("base64"),
});
const context = (_evidence, overrides = {}) => ({ candidateSha: sha, releaseWindow: `2026-12-04:${sha}`, runId: "12345", runAttempt: "1", now, publicKey, poPublicKey, ...overrides });

test("accepts complete synthetic evidence scoped to candidate and release window", () => {
  const result = evaluateEvidence(signed(valid()), context());
  assert.equal(result.ok, true, result.reasons.join("; "));
});

test("fails closed when evidence is absent or unreadable", () => {
  assert.equal(evaluateEvidence(null, context()).ok, false);
  assert.equal(evaluateEvidence("{bad", context()).ok, false);
});

test("rejects stale Firestore backup, missing component or unapproved strategy", () => {
  const stale = valid(); stale.components.firestore.backupAt = new Date(now - 36.01 * 60 * 60 * 1000).toISOString();
  assert.equal(evaluateEvidence(signed(stale), context()).ok, false);
  const missing = valid(); delete missing.components.storage;
  assert.equal(evaluateEvidence(signed(missing), context()).ok, false);
  const unapproved = valid(); unapproved.components.auth.strategyApproved = false;
  assert.equal(evaluateEvidence(signed(unapproved), context()).ok, false);
});

test("requires separate initial restore and periodic mechanism validation", () => {
  const noInitial = valid(); noInitial.components.firestore.restoreVerifiedAt = null;
  assert.equal(evaluateEvidence(signed(noInitial), context()).ok, false);
  const notIsolated = valid(); notIsolated.components.auth.restoreIsolated = false;
  assert.equal(evaluateEvidence(signed(notIsolated), context()).ok, false);
  const missingRestoreProof = valid(); missingRestoreProof.components.storage.restoreEvidence = "";
  assert.equal(evaluateEvidence(signed(missingRestoreProof), context()).ok, false);
  const notDaily = valid(); notDaily.components.firestore.schedule.lastRunSucceeded = false;
  assert.equal(evaluateEvidence(signed(notDaily), context()).ok, false);
  const overdue = valid(); overdue.periodicRestoreValidation.firestore.nextDueAt = "2026-12-03T00:00:00.000Z";
  assert.equal(evaluateEvidence(signed(overdue), context()).ok, false);
  const noPeriodicEvidence = valid(); noPeriodicEvidence.periodicRestoreValidation.storage.evidenceRef = "";
  assert.equal(evaluateEvidence(signed(noPeriodicEvidence), context()).ok, false);
  const future = valid(); future.components.auth.restoreVerifiedAt = "2026-12-05T00:00:00.000Z";
  assert.equal(evaluateEvidence(signed(future), context()).ok, false);
  const futurePeriodic = valid(); futurePeriodic.periodicRestoreValidation.auth.verifiedAt = "2026-12-05T00:00:00.000Z";
  assert.equal(evaluateEvidence(signed(futurePeriodic), context()).ok, false);
});

test("requires protected independent custody and verifiable immutable integrity", () => {
  const sameCustodian = valid(); sameCustodian.custody.releaseSession = sameCustodian.custody.custodian;
  assert.equal(evaluateEvidence(signed(sameCustodian), context()).ok, false);
  const noIntegrity = valid(); noIntegrity.components.auth.integrity = {};
  assert.equal(evaluateEvidence(signed(noIntegrity), context()).ok, false);
});

test("rejects evidence modified after signing", () => {
  const altered = signed(valid());
  altered.components.firestore.backupId = "different-backup";
  assert.equal(evaluateEvidence(altered, context()).ok, false);
});

test("only accepts an explicit, signed, unexpired exception bound to this SHA, window and single workflow attempt", () => {
  const absent = valid(); absent.components.storage = null;
  assert.equal(evaluateEvidence(signed(absent), context()).ok, false);
  absent.exceptions = [signedException({ authorizedBy: "PO", component: "storage", candidateSha: sha, releaseWindow: `2026-12-04:${sha}`, runId: "12345", runAttempt: "1", reason: "synthetic exercise", expiresAt: "2026-12-05T00:00:00.000Z" })];
  assert.equal(evaluateEvidence(signed(absent), context()).ok, true);
  assert.equal(evaluateEvidence(signed(absent), context(undefined, { releaseWindow: `2026-12-05:${sha}` })).ok, false);
  assert.equal(evaluateEvidence(signed(absent), context(undefined, { runId: "12346" })).ok, false);
  assert.equal(evaluateEvidence(signed(absent), context(undefined, { runAttempt: "2" })).ok, false);
  assert.equal(evaluateEvidence(signed(absent), context(undefined, { runId: undefined })).ok, false);
  absent.exceptions = [signedException({ authorizedBy: "PO", component: "storage", candidateSha: sha, releaseWindow: `2026-12-04:${sha}`, reason: "synthetic exercise", expiresAt: "2026-12-04T17:59:59.000Z" })];
  assert.equal(evaluateEvidence(signed(absent), context()).ok, false);
});

test("exceptions are component-scoped and malformed exception lists fail closed", () => {
  const evidence = valid();
  evidence.components.auth = null;
  evidence.components.storage = null;
  evidence.exceptions = [signedException({ authorizedBy: "PO", component: "storage", candidateSha: sha, releaseWindow: `2026-12-04:${sha}`, runId: "12345", runAttempt: "1", reason: "synthetic exercise", expiresAt: "2026-12-05T00:00:00.000Z" })];
  const result = evaluateEvidence(signed(evidence), context());
  assert.equal(result.ok, false);
  assert.ok(result.reasons.some((reason) => reason.startsWith("auth:")));
  assert.ok(!result.reasons.some((reason) => reason.startsWith("storage:")));

  evidence.exceptions = { component: "storage" };
  assert.ok(evaluateEvidence(signed(evidence), context()).reasons.includes("lista de excepciones inválida"));
});

test("missing evidence CLI output names release identity and the responsible next action", () => {
  const result = spawnSync(process.execPath, [new URL("./check-production-backup-evidence.mjs", import.meta.url).pathname], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      GITHUB_SHA: sha,
      GITHUB_RUN_ID: "12345",
      GITHUB_RUN_ATTEMPT: "2",
      STOREOS_RELEASE_WINDOW: `2026-12-04:${sha}`,
    },
  });
  const output = result.stderr;
  assert.equal(result.status, 1);
  assert.match(output, new RegExp(`SHA=${sha}`));
  assert.match(output, /run_id=12345; run_attempt=2/);
  assert.match(output, /Responsable:/);
  assert.match(output, /custodio independiente/i);
});
