import { backupTime, dueDate, localDate, ZONE } from './core.mjs';
import { hasVerifiedBackup } from './verification.mjs';

const HOUR = 3600000;
const SCHEDULE_GRACE = 30 * 60000;
const offset = new Intl.DateTimeFormat('en', { timeZone: ZONE, timeZoneName: 'longOffset' });
const NETWORK_ERROR = /^(?:EAI_AGAIN|ENOTFOUND|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|UND_ERR_CONNECT_TIMEOUT|CLOUD_HTTP_(?:502|503|504))$/;
const BUDGET_ERROR = /^(?:DOCUMENT_LIMIT_EXCEEDED|FIRESTORE_READ_LIMIT_EXCEEDED|READ_BUDGET_REQUIRED|DAILY_READ_BUDGET_EXHAUSTED|QUOTA_MIGRATION_REQUIRED|INVALID_READ_BUDGET_LEDGER)$/;
const ERROR_CODE = /^(?:[A-Z][A-Z0-9_]{1,63}|CLOUD_HTTP_\d{3})$/;

function nextScheduledAt(now) {
  const midnight = Date.parse(`${dueDate(now)}T00:00:00Z`);
  const wall = new Date(midnight + 45 * HOUR);
  const zone = offset.formatToParts(wall).find(part => part.type === 'timeZoneName').value.slice(3) || '+00:00';
  return new Date(`${wall.toISOString().slice(0, 19)}${zone}`).toISOString();
}

export function captureEvidence(state, now) {
  if (typeof state?.lastArchive !== 'string') return null;
  const captured = Date.parse(backupTime(state.lastArchive));
  const completed = Date.parse(state?.lastSuccess);
  if (!Number.isFinite(captured) || !Number.isFinite(completed) || captured > completed || completed > now ||
      !/^[0-9a-f]{64}$/.test(state.sha256 ?? '') || !hasVerifiedBackup(state)) return null;
  return new Date(captured).toISOString();
}

const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;

function lastRun(state, attempt, completed, activity) {
  if (attempt?.startAt && Date.parse(attempt.endAt ?? attempt.startAt) >= Math.max(Date.parse(state.lastFailure) || 0, completed || 0)) {
    const outcome = attempt.outcome === 'running' && activity === 'exited' ? 'interrupted' : attempt.outcome;
    return { at: attempt.startAt, endedAt: attempt.endAt ?? null, kind: attempt.kind, outcome };
  }
  if (completed && completed >= (Date.parse(state.lastFailure) || 0)) {
    return { at: state.lastSuccess, endedAt: state.lastSuccess, kind: state.lastRunKind ?? null, outcome: 'completed' };
  }
  return state.lastFailure ? { at: state.lastFailure, endedAt: state.lastFailure, kind: null, outcome: 'failed' } : null;
}

function reconcile(previous, active, now) {
  const incidents = {};
  const lastResolved = { ...previous.lastResolved };
  let outbox = [...(previous.outbox ?? [])];
  for (const [id, old] of Object.entries(previous.incidents ?? {})) {
    if (active.has(id)) continue;
    lastResolved[id] = { ...old, resolvedAt: now };
    outbox = outbox.filter(event => event.incident !== id || event.phase !== 'reminder');
    outbox.push({ incident: id, phase: 'recovered', at: now });
  }
  for (const id of active) {
    const old = previous.incidents?.[id];
    incidents[id] = old ?? { openedAt: now, lastDeliveredAt: null };
    if (!old) outbox.push({ incident: id, phase: 'opened', at: now });
    else if (old.lastDeliveredAt && Date.parse(now) - Date.parse(old.lastDeliveredAt) >= 24 * HOUR &&
        !outbox.some(event => event.incident === id)) {
      outbox.push({ incident: id, phase: 'reminder', at: now });
    }
  }
  return { incidents, lastResolved, outbox };
}

export function evaluateHealth({ now, checkpoint, config, archive = {}, attempt, activity, previous = {} }) {
  const at = now.toISOString();
  const state = checkpoint ?? {};
  const capturedAt = captureEvidence(state, now);
  const completed = capturedAt ? Date.parse(state.lastSuccess) : null;
  const integrity = capturedAt ? archive.integrity ?? 'inconclusive' : 'unverified';
  const cloud = capturedAt ? archive.cloud ?? 'inconclusive' : 'unverified';
  const valid = integrity === 'verified';
  const localOnly = config.storageMode === 'local' || cloud === 'local-only';
  const confirmed = valid && (cloud === 'uploaded' || cloud === 'local-only');
  const heartbeat = confirmed && (!previous.heartbeat || capturedAt > previous.heartbeat.capturedAt)
    ? { capturedAt, confirmedAt: at, storage: localOnly ? 'local' : 'icloud' }
    : previous.heartbeat ?? null;
  const lastValidAt = valid && (!previous.summary?.lastValidAt || capturedAt > previous.summary.lastValidAt)
    ? capturedAt : previous.summary?.lastValidAt ?? null;
  const ageHours = lastValidAt ? (now - Date.parse(lastValidAt)) / HOUR : null;
  const cloudAgeHours = heartbeat && heartbeat.storage !== 'local' ? (now - Date.parse(heartbeat.capturedAt)) / HOUR : null;
  const requiredCycle = dueDate(new Date(now.getTime() - SCHEDULE_GRACE));
  const scheduled = state.lastScheduledDate ?? (completed && state.lastRunKind !== 'manual' ? dueDate(new Date(completed)) : null);
  const currentAttempt = attempt?.outcome === 'running' && Date.parse(attempt.startAt) > (completed ?? 0);
  const runningScheduled = currentAttempt && activity === 'running' && attempt.kind === 'scheduled' && attempt.cycle >= requiredCycle;
  const error = ERROR_CODE.test(state.lastError ?? '') ? state.lastError : state.lastError ? 'BACKUP_FAILED' : null;
  const approved = config.reviewedPreflightSha256;
  const suspended = Boolean(approved && [state.suspendedForApproval, state.suspendedForVerification].includes(approved));
  const quotaZone = state.readBudgetTimeZone === 'America/Los_Angeles' ? 'America/Los_Angeles' : ZONE;
  const quotaDay = quotaZone === ZONE ? localDate(now)
    : new Intl.DateTimeFormat('en-CA', { timeZone: quotaZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  const reserved = count(state.reservedReads) ?? 0;
  const used = state.readBudgetDate === quotaDay ? reserved : 0;
  const limit = count(config.maxDailyFirestoreReads);
  const perAttempt = count(config.maxFirestoreReads);
  const firestoreReads = count(state.usage?.firestoreReads);
  const storageSnapshotBytes = count(state.verification?.counts?.storageBytes);
  const storageLimit = count(config.maxStorageBytes);
  const budgetExhausted = limit > 0 && perAttempt > 0 && used + perAttempt > limit;
  const active = new Set();
  const keep = (...ids) => { for (const id of ids) if (previous.incidents?.[id]) active.add(id); };

  if (localOnly) active.add('LOCAL_ONLY_DESTINATION');
  if (checkpoint === null) {
    active.add('CHECKPOINT_UNAVAILABLE');
    for (const id of Object.keys(previous.incidents ?? {})) active.add(id);
  } else {
    if (error) active.add(NETWORK_ERROR.test(error) ? 'CAPTURE_NETWORK' : 'CAPTURE_FAILED');
    if (error) keep('CAPTURE_NETWORK', 'CAPTURE_FAILED');
    if (suspended) active.add('CAPTURE_SUSPENDED');
    if (error === 'STORAGE_LIMIT_EXCEEDED' || error === 'LIMITS_REQUIRED') active.add('STORAGE_BUDGET');
    if ((perAttempt > 0 && firestoreReads >= perAttempt * 0.8) ||
        (storageLimit > 0 && storageSnapshotBytes >= storageLimit * 0.9)) active.add('BUDGET_PRESSURE');
    const needsBudget = attempt?.outcome === 'budget' || (!runningScheduled && (!scheduled || scheduled < dueDate(now)));
    if (BUDGET_ERROR.test(error) || (needsBudget && budgetExhausted)) active.add('READ_BUDGET');
    if ((currentAttempt && activity === 'exited') ||
        (previous.incidents?.CAPTURE_INTERRUPTED && (!completed || completed < Date.parse(previous.incidents.CAPTURE_INTERRUPTED.openedAt)))) {
      active.add('CAPTURE_INTERRUPTED');
    }
    if ((!scheduled || scheduled < requiredCycle) && !runningScheduled) active.add('SCHEDULE_MISSED');
    else if (runningScheduled) keep('SCHEDULE_MISSED');
    if (integrity === 'corrupt') active.add('ARCHIVE_CORRUPT');
    if (integrity === 'missing') active.add('ARCHIVE_MISSING');
    if (integrity === 'permission') active.add('ARCHIVE_PERMISSION');
    if (!valid) keep('ARCHIVE_CORRUPT', 'ARCHIVE_MISSING', 'ARCHIVE_PERMISSION', 'ARCHIVE_UNCONFIRMED');
    if (completed && ['not-local', 'inconclusive'].includes(integrity) && now - completed >= HOUR) active.add('ARCHIVE_UNCONFIRMED');
    if (cloud === 'permission') active.add('ICLOUD_PERMISSION');
    if (cloud === 'failed') active.add('ICLOUD_UPLOAD_FAILED');
    if (!confirmed) {
      keep('ICLOUD_PERMISSION', 'ICLOUD_UPLOAD_FAILED', 'ICLOUD_UNCONFIRMED');
      if (completed && (cloud === 'inconclusive' || cloud === 'pending') && now - completed >= HOUR) {
        active.add('ICLOUD_UNCONFIRMED');
      }
    }
  }
  if (ageHours === null || ageHours >= 26 || (cloudAgeHours !== null && cloudAgeHours >= 26)) active.add('BACKUP_OVERDUE');
  const { incidents, lastResolved, outbox } = reconcile(previous, active, at);
  return {
    heartbeat, incidents, lastResolved, outbox, notification: previous.notification ?? {},
    summary: {
      checkedAt: at, storageMode: localOnly ? 'local' : 'icloud', lastRun: checkpoint === null ? previous.summary?.lastRun ?? null : lastRun(state, attempt, completed, activity),
      lastValidAt, lastConfirmedInCloudAt: heartbeat?.storage === 'local' ? null : heartbeat?.capturedAt ?? null, ageHours, cloudAgeHours,
      restore: capturedAt ? { verifiedAt: state.verification.verifiedAt, durationMs: count(state.verification.durationMs) } : null,
      nextScheduledAt: nextScheduledAt(now), scheduledCycle: scheduled, integrity, cloud, captureError: error,
      usage: {
        budgetDay: state.readBudgetDate ?? null, budgetTimeZone: quotaZone, reservedReads: reserved, readLimit: limit,
        readBudgetRemaining: limit === null ? null : Math.max(0, limit - used), encryptedBytes: count(state.bytes),
        firestoreReads, storageSnapshotBytes, storageLimit, storageDownloadedObjects: count(state.usage?.storageDownloadedObjects),
        storageDownloadedBytes: count(state.usage?.storageDownloadedBytes),
      },
      health: [...active].some(id => id !== 'LOCAL_ONLY_DESTINATION') ? 'incident' : localOnly ? 'degraded' : confirmed ? 'healthy' : 'pending',
    },
  };
}

export function recordDelivery(state, now, error = null) {
  const [event, ...outbox] = state.outbox;
  const at = now.toISOString();
  if (error) {
    return { ...state, notification: { ...state.notification, lastAttemptAt: at, error, lastFailureAt: at, lastFailureCode: error } };
  }
  const active = state.incidents[event.incident];
  const incidents = active && event.phase !== 'recovered' && event.at >= active.openedAt
    ? { ...state.incidents, [event.incident]: { ...active, lastDeliveredAt: at } } : state.incidents;
  return { ...state, outbox, incidents, notification: { ...state.notification, lastAttemptAt: at, error: null, lastDeliveredAt: at } };
}
