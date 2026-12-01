import assert from 'node:assert/strict';
import test from 'node:test';
import * as health from './health-state.mjs';

const time = value => new Date(value);
const now = time('2026-12-02T03:15:00Z');
const checkpoint = {
  lastArchive: 'backup-2026-12-02T03-00-00-000Z.tar.gz.age',
  sha256: 'a'.repeat(64), bytes: 120, lastSuccess: '2026-12-02T03:06:00Z',
  lastScheduledDate: '2026-12-01', lastRunKind: 'scheduled',
  verification: {
    version: 1, restoreVerified: true, encryptedArchiveVerified: true, sourceSnapshotVerified: true,
    recoveryRecipientVerified: true, archive: 'backup-2026-12-02T03-00-00-000Z.tar.gz.age',
    archiveSha256: 'a'.repeat(64), verifiedAt: '2026-12-02T03:05:00Z', durationMs: 132000,
  },
};
const valid = { integrity: 'verified', cloud: 'uploaded' };
const config = { reviewedPreflightSha256: 'synthetic', maxFirestoreReads: 10, maxDailyFirestoreReads: 20 };
function evaluate(options = {}) {
  return health.evaluateHealth({ now, checkpoint, config, archive: valid, ...options });
}

test('heartbeat records capture time only after matching restore, local hash and positive upload', () => {
  const result = evaluate();
  assert.equal(result.summary.lastValidAt, '2026-12-02T03:00:00.000Z');
  assert.equal(result.summary.lastConfirmedInCloudAt, '2026-12-02T03:00:00.000Z');
  assert.equal(result.heartbeat.capturedAt, '2026-12-02T03:00:00.000Z');
  assert.equal(result.summary.restore.durationMs, 132000);
  for (const options of [
    { archive: { integrity: 'verified', cloud: 'pending' } },
    { archive: { integrity: 'verified', cloud: 'inconclusive' } },
    { archive: { integrity: 'permission', cloud: 'uploaded' } },
    { archive: { integrity: 'corrupt', cloud: 'uploaded' } },
    { checkpoint: { ...checkpoint, verification: { ...checkpoint.verification, restoreVerified: false } } },
    { checkpoint: { ...checkpoint, verification: { ...checkpoint.verification, archiveSha256: 'b'.repeat(64) } } },
  ]) assert.equal(evaluate(options).heartbeat, null);
});

test('local-only destination records a verified local heartbeat and a persistent degraded warning', () => {
  const result = evaluate({
    config: { ...config, storageMode: 'local' },
    archive: { integrity: 'verified', cloud: 'local-only' },
  });
  assert.equal(result.heartbeat.storage, 'local');
  assert.equal(result.summary.lastConfirmedInCloudAt, null);
  assert.equal(result.summary.cloud, 'local-only');
  assert.equal(result.summary.health, 'degraded');
  assert.ok(result.incidents.LOCAL_ONLY_DESTINATION);
  assert.equal(result.outbox[0].incident, 'LOCAL_ONLY_DESTINATION');
});

test('local-only warning remains visible when the capture checkpoint is unavailable', () => {
  const result = evaluate({ checkpoint: null, config: { ...config, storageMode: 'local' } });
  assert.ok(result.incidents.CHECKPOINT_UNAVAILABLE);
  assert.ok(result.incidents.LOCAL_ONLY_DESTINATION);
  assert.equal(result.summary.storageMode, 'local');
});

test('a corrupt or pending newer copy keeps the historical heartbeat without claiming current confirmation', () => {
  const previous = evaluate();
  const name = 'backup-2026-12-03T03-00-00-000Z.tar.gz.age';
  const next = { ...checkpoint, lastArchive: name, lastScheduledDate: '2026-12-02',
    lastSuccess: '2026-12-03T03:06:00Z', verification: { ...checkpoint.verification, archive: name, verifiedAt: '2026-12-03T03:05:00Z' } };
  const pending = evaluate({ previous, now: time('2026-12-03T03:15:00Z'), checkpoint: next, archive: { integrity: 'verified', cloud: 'pending' } });
  assert.deepEqual(pending.heartbeat, previous.heartbeat);
  assert.equal(pending.summary.cloud, 'pending');
  assert.equal(pending.summary.health, 'pending');
  assert.equal(pending.summary.lastValidAt, '2026-12-03T03:00:00.000Z');
  assert.equal(pending.summary.lastConfirmedInCloudAt, previous.heartbeat.capturedAt);
  const corrupt = evaluate({ previous, archive: { integrity: 'corrupt', cloud: 'uploaded' } });
  assert.ok(corrupt.incidents.ARCHIVE_CORRUPT);
  assert.equal(corrupt.summary.health, 'incident');
});

test('Mexico City deadline allows two scheduler ticks and manual success never fills a nightly slot', () => {
  const manual = { ...checkpoint, lastRunKind: 'manual', lastScheduledDate: '2026-11-30' };
  const before = evaluate({ checkpoint: manual, now: time('2026-12-02T03:29:59Z') });
  assert.equal(before.summary.nextScheduledAt, '2026-12-03T03:00:00.000Z');
  assert.equal(before.incidents.SCHEDULE_MISSED, undefined);
  const after = evaluate({ checkpoint: manual, now: time('2026-12-02T03:30:00Z') });
  assert.ok(after.incidents.SCHEDULE_MISSED);
  assert.equal(evaluate({ checkpoint: manual, now: time('2026-12-02T02:59:59Z'), archive: {} }).summary.nextScheduledAt, '2026-12-02T03:00:00.000Z');
});

test('opens distinct incidents for access, suspension, budget, loss of network and old copies', () => {
  const result = evaluate({
    now: time('2026-12-03T05:01:00Z'),
    checkpoint: { ...checkpoint, lastError: 'ECONNRESET', lastFailure: '2026-12-03T03:10:00Z',
      suspendedForVerification: 'synthetic', readBudgetDate: '2026-12-02', reservedReads: 20 },
    archive: { integrity: 'permission', cloud: 'permission' },
  });
  for (const id of ['ARCHIVE_PERMISSION', 'ICLOUD_PERMISSION', 'CAPTURE_NETWORK', 'CAPTURE_SUSPENDED', 'READ_BUDGET', 'BACKUP_OVERDUE', 'SCHEDULE_MISSED']) {
    assert.ok(result.incidents[id], id);
  }
  assert.equal(result.summary.usage.reservedReads, 20);
  assert.equal(result.summary.lastRun.outcome, 'failed');
  assert.ok(evaluate({ now: time('2026-12-03T05:00:00Z') }).incidents.BACKUP_OVERDUE);
});

test('warns before an authorized budget is consumed and keeps separate cloud age', () => {
  const result = evaluate({
    config: { ...config, maxStorageBytes: 1000 },
    checkpoint: { ...checkpoint, usage: { firestoreReads: 8 },
      verification: { ...checkpoint.verification, counts: { storageBytes: 950 } } },
  });
  assert.ok(result.incidents.BUDGET_PRESSURE);
  assert.equal(result.summary.usage.storageSnapshotBytes, 950);
  const previous = evaluate();
  const newer = 'backup-2026-12-03T03-00-00-000Z.tar.gz.age';
  const pending = evaluate({
    previous, now: time('2026-12-03T05:00:00Z'),
    checkpoint: { ...checkpoint, lastArchive: newer, lastSuccess: '2026-12-03T03:06:00Z',
      verification: { ...checkpoint.verification, archive: newer } },
    archive: { integrity: 'verified', cloud: 'pending' },
  });
  assert.equal(pending.summary.ageHours, 2);
  assert.equal(pending.summary.cloudAgeHours, 26);
  assert.ok(pending.incidents.BACKUP_OVERDUE);
});

test('detects an exited capture before a receipt and keeps its incident during a retry', () => {
  const attempt = { startAt: '2026-12-02T03:10:00Z', cycle: '2026-12-01', kind: 'scheduled', outcome: 'running' };
  const interrupted = evaluate({ attempt, activity: 'exited' });
  assert.ok(interrupted.incidents.CAPTURE_INTERRUPTED);
  assert.equal(interrupted.summary.lastRun.outcome, 'interrupted');
  const restarting = { ...attempt, startAt: '2026-12-02T03:15:00Z' };
  assert.ok(evaluate({ previous: interrupted, attempt: restarting, activity: 'running' }).incidents.CAPTURE_INTERRUPTED);
  const finished = { ...checkpoint, lastSuccess: '2026-12-02T03:19:00Z' };
  assert.equal(evaluate({ previous: interrupted, checkpoint: finished, attempt: restarting, activity: 'exited',
    now: time('2026-12-02T03:20:00Z') }).incidents.CAPTURE_INTERRUPTED, undefined);
});

test('deduplicates unsent alerts, reminds 24 hours after delivery and queues recovery', () => {
  const initial = evaluate({ previous: evaluate(), archive: { integrity: 'corrupt', cloud: 'uploaded' } });
  assert.deepEqual(initial.outbox.map(({ incident, phase }) => [incident, phase]), [['ARCHIVE_CORRUPT', 'opened']]);
  const stillFailing = evaluate({ previous: initial, archive: { integrity: 'corrupt', cloud: 'uploaded' } });
  assert.deepEqual(stillFailing.outbox, initial.outbox);
  const delivered = health.recordDelivery(stillFailing, now);
  const nudge = evaluate({ previous: delivered, now: time('2026-12-03T03:15:00Z'), archive: { integrity: 'corrupt', cloud: 'uploaded' } });
  assert.equal(nudge.outbox[0].phase, 'reminder');
  const recovered = evaluate({ previous: nudge });
  assert.equal(recovered.incidents.ARCHIVE_CORRUPT, undefined);
  assert.equal(recovered.lastResolved.ARCHIVE_CORRUPT.resolvedAt, now.toISOString());
  assert.deepEqual(recovered.outbox.map(event => event.phase), ['recovered']);
});

test('unreadable checkpoint cannot close known incidents or advance the heartbeat', () => {
  const previous = evaluate({ archive: { integrity: 'permission', cloud: 'permission' } });
  const result = evaluate({ previous, checkpoint: null });
  assert.ok(result.incidents.CHECKPOINT_UNAVAILABLE);
  assert.ok(result.incidents.ARCHIVE_PERMISSION);
  assert.ok(result.incidents.ICLOUD_PERMISSION);
  assert.equal(result.heartbeat, null);
});

test('an evicted or inaccessible local copy does not hide a stalled corroboration', () => {
  const late = time('2026-12-02T04:16:00Z');
  const result = evaluate({ previous: evaluate(), now: late, archive: { integrity: 'not-local', cloud: 'uploaded' } });
  assert.ok(result.incidents.ARCHIVE_UNCONFIRMED);
  const localAgain = evaluate({ previous: result, now: late });
  assert.equal(localAgain.incidents.ARCHIVE_UNCONFIRMED, undefined);
  assert.ok(localAgain.outbox.some(event => event.incident === 'ARCHIVE_UNCONFIRMED' && event.phase === 'recovered'));
});

test('malformed archive checkpoint cannot be mistaken for a usable current copy', () => {
  const result = evaluate({ checkpoint: { ...checkpoint, lastArchive: { private: 'invalid' } } });
  assert.equal(result.heartbeat, null);
  assert.equal(result.summary.integrity, 'unverified');
});

test('uses the timezone and actual usage reported by an updated capture checkpoint', () => {
  const result = evaluate({ now: time('2026-12-02T06:45:00Z'), checkpoint: { ...checkpoint,
    readBudgetDate: '2026-12-01', readBudgetTimeZone: 'America/Los_Angeles', reservedReads: 19,
    usage: { firestoreReads: 12, storageDownloadedObjects: 4, storageDownloadedBytes: 108 },
  } });
  assert.equal(result.summary.usage.readBudgetRemaining, 1);
  assert.equal(result.summary.usage.firestoreReads, 12);
  assert.equal(result.summary.usage.storageDownloadedBytes, 108);
});

test('a manual attempt blocked by the budget is visible after the nightly cycle is satisfied', () => {
  const attempt = { startAt: now.toISOString(), kind: 'manual', outcome: 'budget' };
  const state = { ...checkpoint, readBudgetDate: '2026-12-01', reservedReads: 19 };
  const blocked = evaluate({ checkpoint: state, attempt });
  assert.ok(blocked.incidents.READ_BUDGET);
  assert.equal(evaluate({ previous: blocked, now: time('2026-12-02T06:00:00Z'), checkpoint: state, attempt }).incidents.READ_BUDGET, undefined);
});
