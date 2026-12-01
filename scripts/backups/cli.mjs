#!/usr/bin/env node
import { trash } from './trash.mjs';
import { access, mkdtemp, realpath, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { acquireLock, assertRecipient, atomicJson,  command, DEFAULT_DESTINATION, DEFAULT_HOME, DEV, LOCAL_DESTINATION, PROD, ZONE, decryptArchive, encryptDirectory, exists, fileHash, dueDate, localDate, manifest, privateDirectory, prune, publish, readJson, sha256 } from './core.mjs';
import { cleanupStaleWorkspaces, startSupervisor, stopSupervisor, supervisedCommand } from './supervisor.mjs';
import { checkRecoveryIdentity, recoveryKeyProof, checkVerificationRuntime, hasVerifiedBackup, temporaryIdentity, verifyCandidate } from './verification.mjs';
import { capture, connect, restore, validateTarget } from './cloud.mjs';
import { beginCaptureAttempt, finishCaptureAttempt } from './capture-attempt.mjs';
import { openStorageCache, storageInventory } from './storage-cache.mjs';

export function parseArgs(args) {
  const [action, ...rest] = args;
  if (!['preflight', 'run', 'status', 'restore', 'verify', 'unlock', 'check-key'].includes(action)) throw new Error('USAGE');
  const flags = {};
  for (let i = 0; i < rest.length;) {
    if (rest[i] === '--manual') {
      if (action !== 'run' || flags.manual) throw new Error('USAGE');
      flags.manual = true; i += 1; continue;
    }
    if (!['--config', '--archive', '--identity'].includes(rest[i]) || !rest[i + 1] || rest[i + 1].startsWith('--') || flags[rest[i].slice(2)]) throw new Error('USAGE');
    flags[rest[i].slice(2)] = path.resolve(rest[i + 1]);
    i += 2;
  }
  if (['run', 'preflight', 'status', 'unlock'].includes(action) && (flags.identity || flags.archive)) throw new Error('USAGE');
  return { action, ...flags };
}
async function canonicalFuturePath(file) {
  let current = file; const tail = [];
  while (true) {
    try { return path.join(await realpath(current), ...tail.reverse()); }
    catch (error) { if (error.code !== 'ENOENT') throw error; tail.push(path.basename(current)); current = path.dirname(current); }
  }
}
export async function loadConfig(file) {
  const config = await readJson(file);
  for (const key of ['home', 'destination', 'age', 'firebase', 'credentials']) if (config[key] && !path.isAbsolute(config[key])) throw new Error('ABSOLUTE_PATH_REQUIRED');
  config.home ??= DEFAULT_HOME; config.destination ??= DEFAULT_DESTINATION;
  const canonicalHome = await canonicalFuturePath(config.home);
  const cloudHome = path.join(homedir(), 'Library/Mobile Documents');
  if (canonicalHome === cloudHome || canonicalHome.startsWith(`${cloudHome}/`)) throw new Error('UNSAFE_LOCAL_HOME');
  if (!path.isAbsolute(config.age ?? '') || path.resolve(config.home) === path.resolve(config.destination)) throw new Error('INVALID_CONFIG');
  if (config.projectId === PROD) {
    assertRecipient(config.recipient);
    if (config.home !== DEFAULT_HOME || canonicalHome !== DEFAULT_HOME) throw new Error('INVALID_LOCAL_HOME');
    if (config.destination !== DEFAULT_DESTINATION && config.destination !== LOCAL_DESTINATION) throw new Error('INVALID_DESTINATION');
    if (config.destination === LOCAL_DESTINATION && await canonicalFuturePath(config.destination) !== LOCAL_DESTINATION) throw new Error('INVALID_DESTINATION');
    config.storageMode = config.destination === LOCAL_DESTINATION ? 'local' : 'icloud';

  }
  return config;
}
async function stateFor(home) { return await exists(path.join(home, 'state.json')) ? readJson(path.join(home, 'state.json')) : { ownedArchives: [] }; }
export function notificationDecision(previous, message, now) {
  const notifications = previous.notifications ?? (previous.message && Number.isFinite(previous.at) ? { [previous.message]: previous.at } : {});
  const lastSent = notifications[message];
  if (Number.isFinite(lastSent) && now - lastSent < 86400000) return { shouldNotify: false, state: previous };
  return { shouldNotify: true, state: { notifications: { ...notifications, [message]: now } } };
}
export function verificationRetryBlocked(state, config, manual = false) {
  return !manual && Boolean(state.suspendedForVerification && state.suspendedForVerification === config.reviewedPreflightSha256);
}
export function migrateVerificationFailure(state, config) {
  if (state.suspendedForVerification || !/^VERIFICATION_/.test(state.lastError ?? '')) return state;
  return { ...state, suspendedForVerification: config.reviewedPreflightSha256, verificationFailure: state.lastError };
}
export function clearVerificationFailure(state) {
  return { ...state, suspendedForVerification: null, verificationFailure: null };
}
async function notify(config, message) {
  if (process.platform === 'darwin' && config.notifications !== false) {
    const health = await readJson(path.join(config.home, 'health.json')).catch(() => null);
    const checkedAgo = Date.now() - Date.parse(health?.summary?.checkedAt);
    if (checkedAgo >= 0 && checkedAgo <= 8 * 60000 && health.notification?.enabled === true && !health.notification.error) return;
    const noticeFile = path.join(config.home, 'notice.json');
    const previous = await exists(noticeFile) ? await readJson(noticeFile) : {};
    const decision = notificationDecision(previous, message, Date.now());
    if (!decision.shouldNotify) return;
    await atomicJson(noticeFile, decision.state);
    try { await command('/usr/bin/osascript', ['-e', `display notification "${message}" with title "Respaldos de Store OS"`]); } catch { /* Status remains authoritative when notifications are disabled by macOS. */ }
  }
}
// request() never retries a page and times out after two minutes.
const FIRESTORE_REQUEST_TIMEOUT_MS = 120000;
const QUOTA_ZONE = 'America/Los_Angeles';
const MAX_ATTEMPT_MS = 180000;
function budgetPolicy(config) {
  const { maxFirestoreReads, maxDailyFirestoreReads, maxStorageBytes } = config;
  if (!Number.isSafeInteger(maxFirestoreReads) || maxFirestoreReads < 1 ||
      !Number.isSafeInteger(maxDailyFirestoreReads) || maxDailyFirestoreReads < maxFirestoreReads ||
      (config.projectId === PROD && (maxFirestoreReads > 2000 || maxDailyFirestoreReads > 10000))) {
    throw new Error('READ_BUDGET_REQUIRED');
  }
  if (!Number.isSafeInteger(maxStorageBytes) || maxStorageBytes < 0) throw new Error('LIMITS_REQUIRED');
  return { maxFirestoreReads, maxDailyFirestoreReads, maxStorageBytes };
}
function configFingerprint(config) {
  return sha256(JSON.stringify({
    projectId: config.projectId, bucket: config.bucket, destination: config.destination, recipient: config.recipient,
    firebase: config.firebase, age: config.age, credentials: config.credentials, policyVersion: 2, ...budgetPolicy(config),
  }));
}
export async function preflight(config) {
  const policy = budgetPolicy(config);
  if (config.projectId === PROD) validateTarget(config, false, {}); // Offline check. run validates its actual environment.
  const checkedAt = new Date();
  const report = {
    checkedAt: checkedAt.toISOString(), fingerprint: configFingerprint(config), projectId: config.projectId,
    firestoreReadOperations: 0, quotaTimeZone: QUOTA_ZONE, quotaDay: localDate(checkedAt, QUOTA_ZONE),
    ...policy,
  };
  await atomicJson(path.join(config.home, 'preflight.json'), report);
  return report;
}
export function reservedReadsForDay(state, now, dailyLimit, requireAuditedLedger = false) {
  const day = localDate(now, QUOTA_ZONE);
  // Legacy preflights and discovery were not included in the old ledger.
  if (requireAuditedLedger) {
    if (state.readBudgetTimeZone !== QUOTA_ZONE) return dailyLimit;
    const { readBudgetDate, reservedReads } = state;
    const timestamp = Date.parse(`${readBudgetDate}T00:00:00Z`);
    if (!Number.isFinite(timestamp) || new Date(timestamp).toISOString().slice(0, 10) !== readBudgetDate ||
        readBudgetDate > day || !Number.isSafeInteger(reservedReads) || reservedReads < 0) {
      throw new Error('INVALID_READ_BUDGET_LEDGER');
    }
  }
  // The old ledger overwrote the earlier Mexico City date even if it still
  // overlapped the active Pacific quota. Wait out that ambiguous window.
  if (!state.readBudgetTimeZone && state.readBudgetDate !== day && state.readBudgetDate === localDate(now)) return dailyLimit;
  if (state.readBudgetDate !== day) return 0;
  if (!Number.isSafeInteger(state.reservedReads) || state.reservedReads < 0) throw new Error('INVALID_READ_BUDGET_LEDGER');
  return state.reservedReads;
}
function scheduledCheckpoint(state) {
  if (state.lastScheduledDate) return state.lastScheduledDate;
  if (hasVerifiedBackup(state) && state.lastRunKind !== 'manual') return dueDate(new Date(state.lastSuccess));
  return null;
}
export async function runBackup(config, clientFactory = connect, now = new Date(), { manual = false, lock = acquireLock } = {}) {
  await privateDirectory(config.home);
  const stateFile = path.join(config.home, 'state.json');
  const attemptStartedAt = Date.now();
  let release;
  try { release = await lock(config.home); } catch (error) { await status(config, false); throw error; }
  let dir; let client; let verificationRoot; let workspace; let supervision; let storageAttempt;
  let attempt;
  let outcome = 'failed';
  try {
    await cleanupStaleWorkspaces(config.home);
    let state = await stateFor(config.home);
    const migratedState = migrateVerificationFailure(state, config);
    if (migratedState !== state) { state = migratedState; await atomicJson(stateFile, state); }
    // A manual capture never satisfies the nightly cycle. Legacy state without
    // an explicit checkpoint derives it from its last scheduled success only.
    const lastScheduledDate = scheduledCheckpoint(state);
    // Extra copies require a prior scheduled success: an old installed runtime
    // must never fall back to the manual lastSuccess and skip tonight.
    if (!manual && hasVerifiedBackup(state) && lastScheduledDate && dueDate(now) <= lastScheduledDate) return { skipped: true };
    attempt = await beginCaptureAttempt(config.home, new Date(), manual, now);
    if (manual && (!hasVerifiedBackup(state) || !lastScheduledDate)) throw new Error('INITIAL_SCHEDULE_REQUIRED');
    if (verificationRetryBlocked(state, config, manual)) {
      outcome = 'suspended';
      return { skipped: true, suspended: true, verificationReviewRequired: true };
    }
    validateTarget(config);
    const recoveryProof = await recoveryKeyProof(config);
    if (state.suspendedForApproval && state.suspendedForApproval === config.reviewedPreflightSha256) {
      outcome = 'suspended';
      const priorLimit = state.approvalFailure ?? state.lastError;
      const reason = ['FIRESTORE_READ_LIMIT_EXCEEDED', 'STORAGE_LIMIT_EXCEEDED', 'DOCUMENT_LIMIT_EXCEEDED'].includes(priorLimit)
        ? priorLimit : 'BACKUP_SUSPENDED';
      return manual ? { skipped: true, suspended: true, reason } : { skipped: true, suspended: true };
    }
    const preflightFile = path.join(config.home, 'preflight.json');
    const fingerprint = configFingerprint(config);
    const report = await exists(preflightFile) ? await readJson(preflightFile) : null;
    if (report?.fingerprint !== fingerprint || !/^\d{4}-\d{2}-\d{2}$/.test(report.quotaDay ?? '') ||
        config.reviewedPreflightSha256 !== await fileHash(preflightFile)) throw new Error('PREFLIGHT_REVIEW_REQUIRED');
    const budgetDate = localDate(now, QUOTA_ZONE);
    const requestMayCrossReset = () => budgetDate !== localDate(
      new Date(now.getTime() + Date.now() - attemptStartedAt + FIRESTORE_REQUEST_TIMEOUT_MS), QUOTA_ZONE,
    );
    if (requestMayCrossReset()) {
      outcome = 'budget';
      return { skipped: true, quotaResetPending: true };
    }
    if (config.projectId === PROD && state.readBudgetTimeZone !== QUOTA_ZONE) {
      outcome = 'budget';
      await atomicJson(stateFile, { ...state, lastFailure: new Date().toISOString(), lastError: 'QUOTA_MIGRATION_REQUIRED' });
      await notify(config, 'Falta conciliar el presupuesto de lecturas durante la actualización.');
      return { skipped: true, quotaMigrationRequired: true };
    }
    const usedBudget = reservedReadsForDay(state, now, config.maxDailyFirestoreReads, config.projectId === PROD);
    if (usedBudget + config.maxFirestoreReads > config.maxDailyFirestoreReads) {
      outcome = 'budget';
      await notify(config, 'Se agotó el presupuesto diario de lecturas para respaldos.');
      return { skipped: true, dailyBudgetExhausted: true };
    }
    if (config.projectId === PROD) {
      try {
        await privateDirectory(config.destination);
        await access(config.destination, constants.R_OK | constants.W_OK);
      }
      catch (error) { throw new Error(archiveAccessCode(error)); }
    }
    await checkVerificationRuntime(config);
    // Reserve the whole attempt before cloud access, including crashes and retries.
    state.readBudgetDate = budgetDate; state.readBudgetTimeZone = QUOTA_ZONE;
    state.reservedReads = usedBudget + config.maxFirestoreReads;
    await atomicJson(stateFile, state);
    // A failed or interrupted previous run never becomes a successful archive.
    await command(config.age, ['--version']);
    workspace = await mkdtemp(path.join(config.home, 'capture-'));
    supervision = await startSupervisor(workspace, MAX_ATTEMPT_MS, config.destination);
    dir = path.join(workspace, 'snapshot'); await privateDirectory(dir);
    client = await clientFactory(config);
    const captureStartedAt = new Date().toISOString();
    if (client.storage) storageAttempt = { startedAt: captureStartedAt, usage: client.storage.usage };
    const inventory = storageInventory(await client.files(), config.maxStorageBytes);
    const readTime = new Date().toISOString();
    let firestoreReads = 0;
    const docs = await client.documents({
      maxReads: config.maxFirestoreReads, readTime,
      beforePage: () => { if (requestMayCrossReset()) throw new Error('QUOTA_RESET_PENDING'); },
      onRead: count => { firestoreReads += count; },
    });
    const cache = client.storage ? await openStorageCache(config.home, config.bucket) : null;
    const { storageCacheHits, storageCheckpoint, ...details } = await capture(
      { ...client, documents: async () => docs }, config, dir, undefined, { inventory, cache },
    );
    if (storageAttempt) {
      storageAttempt.cacheHits = storageCacheHits;
      storageAttempt.finishedAt = details.intervals.storage.finishedAt;
    }
    details.firestoreReadTime = readTime;
    details.usage = {
      firestoreReads,
      storageDownloadedObjects: client.storage?.usage.downloadedObjects ?? 0,
      storageDownloadedBytes: client.storage?.usage.downloadedBytes ?? 0,
      storageListRequests: client.storage?.usage.listRequests ?? 0,
      storageGetRequests: client.storage?.usage.getRequests ?? 0,
      storageCacheHits,
    };
    details.intervals.firestore.startedAt = captureStartedAt;
    details.intervals.storage.startedAt = captureStartedAt;
    await manifest(dir, { projectId: config.projectId, bucket: config.bucket, captureStartedAt, createdAt: now.toISOString(), ...details });
    const encrypted = `${dir}.age`;
    verificationRoot = path.join(workspace, 'verification');
    const key = await temporaryIdentity(config, path.join(verificationRoot, 'key'), supervision);
    try {
      await encryptDirectory(dir, encrypted, [config.recipient, key.recipient], config.age, (executable, args) => supervisedCommand(supervision, executable, args, { cwd: workspace, env: process.env }));
      const encryptedBytes = (await stat(encrypted)).size; const encryptedSha256 = await fileHash(encrypted);
      const name = `backup-${now.toISOString().replace(/[:.]/g, '-')}.tar.gz.age`;
      const verification = await publish(encrypted, config.destination, name, async candidate => {
        await atomicJson(path.join(workspace, 'pending-publication.json'), { candidate });
        let receipt;
        try { receipt = await verifyCandidate(config, candidate, key.identity, path.join(verificationRoot, 'emulators'), dir, supervision); }
        catch (error) { error.verificationFailure = true; throw error; }
        await stopSupervisor(supervision); supervision = undefined; verificationRoot = undefined; workspace = undefined;
        return receipt;
      }).catch(error => {
        if (!error.verificationFailure && ['EPERM', 'EACCES'].includes(error.code)) throw new Error('ARCHIVE_ACCESS_DENIED');
        throw error;
      });
      verification.archive = name;
      verification.recoveryRecipient = recoveryProof.recipient; verification.recoveryRecipientVerified = true;
      const next = { ...clearVerificationFailure(state), lastSuccess: new Date().toISOString(), lastScheduledDate: manual ? lastScheduledDate : dueDate(now), lastRunKind: manual ? 'manual' : 'scheduled', lastArchive: name, bytes: encryptedBytes, sha256: encryptedSha256, cloudAvailability: config.storageMode === 'local' ? 'local-only' : 'not-verified', verification, usage: details.usage, ownedArchives: [...new Set([...state.ownedArchives, name])], lastError: null, suspendedForApproval: null, approvalFailure: null,
        ...(storageAttempt && { lastStorageAttempt: { ...storageAttempt, completed: true } }),
      };
      await atomicJson(stateFile, next); // Commit success before retention; failures cannot erase the previous backup.
      next.storageCacheCleanupError = null;
      try { await storageCheckpoint(); } catch (error) { next.storageCacheCleanupError = safeCode(error); }
      // Production retention resumes after the independent cloud proof is available.
      const preserve = config.projectId === PROD || manual || config.preserveArchives !== false;
      const retention = preserve
        ? { ownedNames: next.ownedArchives, retentionError: next.lastRetentionError ?? null }
        : await pruneTolerant(config.destination, next.ownedArchives);
      next.ownedArchives = retention.ownedNames; next.lastRetentionError = retention.retentionError;
      await atomicJson(stateFile, next);
      outcome = 'completed';
      return { completed: true, mode: next.lastRunKind, storageMode: config.storageMode, lastScheduledDate: next.lastScheduledDate, archive: name, bytes: next.bytes, verification, cloudAvailability: next.cloudAvailability, usage: next.usage, storageCacheCleanupError: next.storageCacheCleanupError, retentionError: retention.retentionError };
    } finally { await trash(encrypted); }
  } catch (error) {
    const state = await stateFor(config.home);
    await atomicJson(stateFile, { ...state, lastFailure: new Date().toISOString(), lastError: safeCode(error), ...(storageAttempt && { lastStorageAttempt: { ...storageAttempt, finishedAt: new Date().toISOString(), completed: false } }), ...(error.verificationFailure ? { suspendedForVerification: config.reviewedPreflightSha256, verificationFailure: safeCode(error) } : {}), ...(/^(FIRESTORE_READ_LIMIT_EXCEEDED|STORAGE_LIMIT_EXCEEDED)$/.test(error.message) ? { suspendedForApproval: config.reviewedPreflightSha256, approvalFailure: safeCode(error) } : {}) });
    await notify(config, 'El respaldo falló. Revisa el estado local.');
    throw error;
  } finally {
    try {
      try { if (client) await client.close(); }
      finally {
        try { if (supervision) await stopSupervisor(supervision); }
        finally { if (workspace) await trash(workspace); }
      }
    } finally {
      try { if (attempt) await finishCaptureAttempt(config.home, attempt, outcome); }
      finally { await release(); }
    }
  }
}
export function safeCode(error) {
  const safe = /^(?:[A-Z_]+|CLOUD_HTTP_\d{3}|COMMAND_(?:FAILED|UNAVAILABLE):[a-z-]+)$/;
  if (safe.test(error?.message ?? '')) return error.message;
  // Errno codes (ETIMEDOUT, ECONNRESET, EAI_AGAIN…) are constants without private data and
  // separate transient network failures from other generic backup errors.
  for (const candidate of [error?.code, error?.cause?.code]) if (safe.test(candidate ?? '')) return candidate;
  return 'BACKUP_FAILED';
}
// macOS may deny moving iCloud Drive files to the Trash (TCC). Per decision of 2026-11-08 the
// operator removes excess copies manually, so a denied retention trash is a recorded warning:
// the verified backup stays successful. Structural retention errors remain fatal.
export async function pruneTolerant(destination, ownedNames) {
  try { return { ownedNames: await prune(destination, ownedNames), retentionError: null }; }
  catch (error) { if (safeCode(error) !== 'TRASH_FAILED') throw error; return { ownedNames, retentionError: 'TRASH_FAILED' }; }
}
function archiveAccessCode(error) {
  if (error.code === 'EPERM' || error.code === 'EACCES') return 'ARCHIVE_ACCESS_DENIED';
  if (error.code === 'ENOENT') return 'ARCHIVE_NOT_FOUND';
  return 'ARCHIVE_READ_FAILED';
}
export async function status(config, checkIntegrity = true, now = new Date()) {
  const state = await stateFor(config.home);
  const functional = hasVerifiedBackup(state);
  const ageHours = functional ? (now.getTime() - new Date(state.lastSuccess).getTime()) / 3600000 : null;
  const lastScheduledDate = scheduledCheckpoint(state);
  const lastDueDate = dueDate(now);
  const today = localDate(now);
  const nextDate = lastDueDate === today ? localDate(new Date(Date.parse(`${today}T12:00:00Z`) + 86400000)) : today;
  const lastFile = state.lastArchive ? path.join(config.destination, state.lastArchive) : null;
  let locallyAvailable = false;
  let archiveIntegrityVerified = null;
  let archiveError = null;
  if (lastFile) {
    try {
      if (!await exists(lastFile)) throw Object.assign(new Error('ARCHIVE_NOT_FOUND'), { code: 'ENOENT' });
      locallyAvailable = true;
      if (checkIntegrity && functional) {
        archiveIntegrityVerified = await fileHash(lastFile) === state.sha256;
        if (!archiveIntegrityVerified) archiveError = 'ARCHIVE_INTEGRITY_FAILED';
      }
    } catch (error) {
      archiveError = archiveAccessCode(error);
      locallyAvailable = false;
    }
  }
  const overdue = Boolean(archiveError) || ageHours === null || ageHours >= 26 || !locallyAvailable;
  if (overdue) await notify(config, 'No hay un respaldo completo disponible de las últimas 26 horas.');
  const verificationSuspended = Boolean(state.suspendedForVerification && state.suspendedForVerification === config.reviewedPreflightSha256);
  const approvalSuspended = Boolean(state.suspendedForApproval && state.suspendedForApproval === config.reviewedPreflightSha256);
  let budgetError = null;
  if (config.projectId === PROD) {
    if (state.readBudgetTimeZone !== QUOTA_ZONE) budgetError = 'QUOTA_MIGRATION_REQUIRED';
    else {
      try { reservedReadsForDay(state, now, config.maxDailyFirestoreReads, true); }
      catch { budgetError = 'INVALID_READ_BUDGET_LEDGER'; }
    }
  }
  const captureError = state.lastError ?? null;
  const verificationFailure = verificationSuspended ? state.verificationFailure ?? null : null;
  const suspensionReason = budgetError ?? (verificationSuspended
    ? verificationFailure ?? 'VERIFICATION_REVIEW_REQUIRED'
    : approvalSuspended ? state.approvalFailure ?? captureError ?? 'PREFLIGHT_REVIEW_REQUIRED' : null);
  return {
    lastSuccess: functional ? state.lastSuccess : null,
    lastFailure: state.lastFailure ?? null,
    verification: functional ? state.verification : null,
    hasVerifiedBackup: functional && locallyAvailable && !archiveError,
    archiveIntegrityVerified, ageHours, overdue, locallyAvailable, bytes: state.bytes ?? null,
    archiveError, captureError, lastError: archiveError ?? captureError,
    retentionError: state.lastRetentionError ?? null,
    suspended: Boolean(budgetError) || approvalSuspended || verificationSuspended,
    budgetError, suspensionAction: manualGuidance[suspensionReason] ?? null,
    verificationSuspended, verificationFailure, suspensionReason,
    lastScheduledDate, scheduleDue: !lastScheduledDate || lastDueDate > lastScheduledDate,
    nextScheduled: { date: nextDate, time: '21:00', timeZone: ZONE },
    readBudgetDate: state.readBudgetDate ?? null, reservedReads: state.reservedReads ?? 0,
    usage: state.usage ?? null, storageMode: config.storageMode ?? 'icloud',
    cloudAvailability: config.storageMode === 'local' ? 'local-only' : 'not-verified',
    locked: await exists(path.join(config.home, 'run.lock')),
  };
}
export async function main(args = process.argv.slice(2)) {
  process.umask(0o077);
  const options = parseArgs(args);
  if (options.action === 'run' && await exists(DEFAULT_HOME) && await realpath(DEFAULT_HOME) === DEFAULT_HOME) {
    let maintenance;
    try { maintenance = await acquireLock(DEFAULT_HOME); await cleanupStaleWorkspaces(DEFAULT_HOME); }
    catch (error) { if (error.message !== 'LOCKED') throw error; }
    finally { if (maintenance) await maintenance(); }
  }
  const config = await loadConfig(options.config ?? path.join(DEFAULT_HOME, 'config.json'));
  if (options.action === 'check-key') {
    if (!options.identity || options.archive) throw new Error('USAGE');
    await privateDirectory(config.home);
    return checkRecoveryIdentity(config, options.identity);
  }
  if (options.action === 'status') return status(config);
  if (options.action === 'unlock') {
    const lock = path.join(config.home, 'run.lock'); const owner = await readJson(path.join(lock, 'owner.json'));
    try { process.kill(owner.pid, 0); throw new Error('LOCK_OWNER_RUNNING'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
    await trash(lock); return { unlocked: true };
  }
  if (options.action === 'run') {
    const result = await runBackup(config, connect, new Date(), { manual: options.manual === true });
    await status(config, false);
    if (options.manual && result.skipped) {
      if (result.dailyBudgetExhausted) throw new Error('DAILY_READ_BUDGET_EXHAUSTED');
      if (result.quotaResetPending) throw new Error('QUOTA_RESET_PENDING');
      if (result.quotaMigrationRequired) throw new Error('QUOTA_MIGRATION_REQUIRED');
      throw new Error(result.reason ?? 'BACKUP_SUSPENDED');
    }
    return result;
  }
  if (options.action === 'preflight') {
    await privateDirectory(config.home);
    const release = await acquireLock(config.home);
    try {
      const report = await preflight(config);
      return { ...report, approvalSha256: await fileHash(path.join(config.home, 'preflight.json')) };
    } finally { await release(); }
  }
  if (!options.archive || !options.identity) throw new Error('USAGE');
  // Neither verify nor restore opens any production connection.
  if (options.action === 'restore') validateTarget(config, true);
  await privateDirectory(config.home); const release = await acquireLock(config.home); let dir; let client; let supervision;
  try {
    await command(config.age, ['--version']);
    dir = await mkdtemp(path.join(config.home, 'capture-'));
    supervision = await startSupervisor(dir);
    if (options.action === 'verify') {
      await checkVerificationRuntime(config);
      const verification = await verifyCandidate(config, options.archive, options.identity, path.join(dir, 'emulators'), undefined, supervision);
      return { verified: true, counts: verification.counts, projectId: verification.sourceProjectId, verification };
    }
    const info = await decryptArchive(options.archive, path.join(dir, 'payload'), options.identity, config.age);
    client = await connect(config, true);
    return await restore(client, config, path.join(dir, 'payload'), info);
  } finally { try { try { if (client) await client.close(); } finally { if (supervision) await stopSupervisor(supervision); else if (dir) await trash(dir); } } finally { await release(); } }
}
const manualGuidance = {
  DAILY_READ_BUDGET_EXHAUSTED: 'Revisa el consumo y espera el siguiente reinicio de cuota de California.',
  QUOTA_RESET_PENDING: 'Vuelve a intentar después del reinicio de cuota de California.',
  INVALID_READ_BUDGET_LEDGER: 'Verifica la fecha y las reservas del registro local antes de reintentar.',
  QUOTA_MIGRATION_REQUIRED: 'Completa la conciliación local de lecturas descrita en docs/BACKUPS.md.',
  STORAGE_LIMIT_EXCEEDED: 'Consulta el límite de bytes y el consumo de Storage antes de reintentar.',
  FIRESTORE_READ_LIMIT_EXCEEDED: 'Revisa el consumo del respaldo y el margen de lecturas antes de reintentar.',
  DOCUMENT_LIMIT_EXCEEDED: 'Actualiza y revisa el preflight local para usar la política de lecturas vigente.',
  BACKUP_SUSPENDED: 'Ejecuta status y atiende la causa de suspensión antes de intentar otra captura.',
};
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().then(result => {
    if (!result?.skipped) console.log(JSON.stringify(result, null, 2));
  }).catch(error => {
    const code = safeCode(error);
    console.error(`Respaldos: ${code}. ${manualGuidance[code] ?? 'Consulta docs/BACKUPS.md.'}`);
    process.exitCode = code === 'LOCKED' && !process.argv.includes('--manual') ? 0 : 1;
  });
}
