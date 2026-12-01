import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { atomicJson, sha256 } from './core.mjs';
import { inspectArchive, monitor, probeUpload } from './health-monitor.mjs';
import { beginCaptureAttempt, captureActivity, finishCaptureAttempt } from './capture-attempt.mjs';

async function workspace(t) {
  const home = await mkdtemp(path.join(tmpdir(), 'store-os-health-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const name = 'backup-2026-12-02T03-00-00-000Z.tar.gz.age';
  const archive = path.join(home, name);
  const data = 'synthetic encrypted bytes';
  const hash = sha256(data);
  const checkpoint = {
    lastArchive: name, sha256: hash, lastSuccess: '2026-12-02T03:05:00Z', lastScheduledDate: '2026-12-01',
    verification: { version: 1, archive: name, archiveSha256: hash, verifiedAt: '2026-12-02T03:04:00Z',
      sourceSnapshotVerified: true, restoreVerified: true, encryptedArchiveVerified: true, recoveryRecipientVerified: true },
  };
  await writeFile(archive, data);
  await atomicJson(path.join(home, 'state.json'), checkpoint);
  return { config: { home, destination: home }, archive, checkpoint, data };
}

const now = new Date('2026-12-02T03:15:00Z');
const uploaded = async () => ({ cloud: 'uploaded', locallyCurrent: true });

test('hashes real synthetic bytes and rejects a modified archive even when Foundation reports uploaded', async t => {
  const { archive, checkpoint } = await workspace(t);
  assert.deepEqual(await inspectArchive(archive, checkpoint.sha256, uploaded), { integrity: 'verified', cloud: 'uploaded' });
  await writeFile(archive, 'changed');
  assert.deepEqual(await inspectArchive(archive, checkpoint.sha256, uploaded), { integrity: 'corrupt', cloud: 'uploaded' });
});

test('local-only health check verifies the local archive without querying iCloud', async t => {
  const { config, checkpoint } = await workspace(t);
  let probeCalls = 0;
  const state = await monitor({ ...config, storageMode: 'local' }, {
    now,
    probe: async () => { probeCalls += 1; throw new Error('must not query iCloud'); },
    send: async () => {},
  });
  assert.equal(probeCalls, 0);
  assert.equal(state.summary.integrity, 'verified');
  assert.equal(state.summary.cloud, 'local-only');
  assert.equal(state.summary.health, 'degraded');
  assert.equal(state.heartbeat.storage, 'local');
});

test('rejects symlinks and detects replacement while corroborating upload', async t => {
  const { archive, checkpoint, data } = await workspace(t);
  const evidence = await inspectArchive(archive, checkpoint.sha256, async () => {
    await rm(archive);
    await writeFile(archive, data);
    return uploaded();
  });
  assert.equal(evidence.integrity, 'inconclusive');
  const link = archive + '.link';
  await symlink(archive, link);
  assert.equal((await inspectArchive(link, checkpoint.sha256, uploaded)).integrity, 'corrupt');
});

test('does not hash a placeholder and keeps Foundation failures sanitized', async t => {
  const { archive, checkpoint } = await workspace(t);
  assert.deepEqual(await inspectArchive(archive, checkpoint.sha256, async () => ({ cloud: 'pending', locallyCurrent: false })),
    { integrity: 'not-local', cloud: 'pending' });
  assert.deepEqual(await inspectArchive(archive, checkpoint.sha256, async () => { throw new Error('private owner path'); }),
    { integrity: 'verified', cloud: 'inconclusive' });
  for (const cloud of ['pending', 'permission', 'failed', 'inconclusive']) {
    assert.deepEqual(await probeUpload(archive, async () => JSON.stringify({ cloud, locallyCurrent: null })), { cloud, locallyCurrent: null });
  }
  assert.equal((await probeUpload(archive, async () => '{"cloud":"uploaded"}')).cloud, 'inconclusive');
});

test('macOS Foundation probe cannot confirm a plain local file or a missing path', { skip: process.platform !== 'darwin' }, async t => {
  const { archive } = await workspace(t);
  const script = fileURLToPath(new URL('./icloud-status.jxa', import.meta.url));
  for (const candidate of [archive, archive + '.missing']) {
    const output = execFileSync('/usr/bin/osascript', ['-l', 'JavaScript', script, candidate], { encoding: 'utf8', timeout: 10000 });
    assert.deepEqual(JSON.parse(output), { cloud: 'inconclusive', locallyCurrent: null });
  }
});

test('Foundation upload classification requires explicit positive evidence and prioritizes reported failures', async () => {
  const source = await readFile(new URL('./icloud-status.jxa', import.meta.url), 'utf8');
  const uploadStatus = runInNewContext(source + '\nuploadStatus', { ObjC: { import() {} } });
  const reported = { ubiquitous: true, uploaded: true, uploading: false };
  assert.equal(uploadStatus(reported), 'uploaded');
  assert.equal(uploadStatus({ ...reported, ubiquitous: false }), 'inconclusive');
  assert.equal(uploadStatus({ ...reported, uploading: null }), 'inconclusive');
  assert.equal(uploadStatus({ ...reported, uploading: true }), 'pending');
  assert.equal(uploadStatus({ ...reported, uploadError: 'permission' }), 'permission');
  assert.equal(uploadStatus({ ...reported, conflict: true }), 'failed');
});

test('a denied local path keeps its permission error when Foundation has no upload evidence', { skip: process.getuid?.() === 0 }, async t => {
  const { config } = await workspace(t);
  const restricted = path.join(config.home, 'restricted');
  await mkdir(restricted);
  const archive = path.join(restricted, 'synthetic.age');
  await writeFile(archive, 'synthetic');
  await chmod(restricted, 0o000);
  try {
    assert.deepEqual(await inspectArchive(archive, sha256('synthetic')), { integrity: 'permission', cloud: 'inconclusive' });
  } finally {
    await chmod(restricted, 0o700);
  }
});

test('persists the incident and notification failure during network loss and sends recovery once connectivity returns', async t => {
  const { archive, config, data } = await workspace(t);
  const healthPath = path.join(config.home, 'health.json');
  const deliveries = [];
  const fakeSend = async (message, event) => {
    const disk = JSON.parse(await readFile(healthPath, 'utf8'));
    assert.ok(disk.outbox.some(queued => queued.incident === event.incident && queued.phase === event.phase));
    assert.doesNotMatch(message, /backup-\d|sha256|private owner/);
    deliveries.push(event.phase);
  };
  await monitor(config, { now, probe: uploaded, send: fakeSend });
  await writeFile(archive, 'changed');
  const failed = await monitor(config, { now, probe: uploaded, send: async () => {
    throw Object.assign(new Error('private owner'), { code: 'ENETUNREACH' });
  } });
  assert.equal(failed.notification.error, 'CHANNEL_NETWORK');
  assert.ok(failed.incidents.ARCHIVE_CORRUPT);
  assert.equal(failed.outbox[0].phase, 'opened');
  assert.equal((await stat(healthPath)).mode & 0o777, 0o600);
  assert.doesNotMatch(await readFile(healthPath, 'utf8'), /backup-\d|private owner|archiveSha256/);
  await writeFile(archive, data);
  const recovered = await monitor(config, { now: new Date('2026-12-02T03:30:00Z'), probe: uploaded, send: fakeSend });
  assert.deepEqual(deliveries, ['opened', 'recovered']);
  assert.equal(recovered.notification.error, null);
  assert.equal(recovered.notification.lastFailureCode, 'CHANNEL_NETWORK');
  assert.equal(recovered.incidents.ARCHIVE_CORRUPT, undefined);
  assert.deepEqual(recovered.outbox, []);
  await monitor(config, { now, probe: uploaded, send: fakeSend });
  assert.deepEqual(deliveries, ['opened', 'recovered']);
});

test('retention runs once and only for a currently confirmed archive with explicit policy', async t => {
  const { config, checkpoint } = await workspace(t);
  await atomicJson(path.join(config.home, 'state.json'), { ...checkpoint, ownedArchives: [checkpoint.lastArchive] });
  const calls = [];
  const pruneCopies = async (destination, names) => { calls.push({ destination, names }); };
  const enabled = { ...config, preserveArchives: false, notifications: false };
  await monitor(enabled, { now, probe: async () => ({ cloud: 'pending', locallyCurrent: true }), pruneCopies });
  await monitor({ ...enabled, preserveArchives: true }, { now, probe: uploaded, pruneCopies });
  assert.deepEqual(calls, []);
  const verified = await monitor(enabled, { now, probe: uploaded, pruneCopies });
  assert.deepEqual(calls, [{ destination: config.destination, names: [checkpoint.lastArchive] }]);
  assert.equal(verified.retention.error, null);
  await monitor(enabled, { now, probe: uploaded, pruneCopies });
  assert.equal(calls.length, 1);
});

test('capture journal detects process exit and remains distinct from the checkpoint', async t => {
  const { config, checkpoint } = await workspace(t);
  const attempt = await beginCaptureAttempt(config.home, now, false);
  assert.equal(attempt.cycle, '2026-12-01');
  const observed = { ...attempt, birth: 'synthetic start stamp' };
  assert.equal(captureActivity(observed, () => ({ state: 'S', birth: observed.birth })), 'running');
  assert.equal(captureActivity(observed, () => ({ state: 'S', birth: 'reused process' })), 'exited');
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  const exited = once(child, 'exit');
  child.kill('SIGKILL');
  await exited;
  assert.equal(captureActivity({ ...observed, pid: child.pid }), 'exited');
  await finishCaptureAttempt(config.home, attempt, 'budget', now);
  const disk = JSON.parse(await readFile(path.join(config.home, 'run-attempt.json'), 'utf8'));
  assert.equal(disk.outcome, 'budget');
  assert.equal(disk.endAt, now.toISOString());
  assert.deepEqual(JSON.parse(await readFile(path.join(config.home, 'state.json'), 'utf8')), checkpoint);
});
