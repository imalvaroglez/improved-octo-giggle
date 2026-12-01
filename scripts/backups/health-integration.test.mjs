import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runBackup } from './cli.mjs';
import { atomicJson } from './core.mjs';

test('CLI records a suspended attempt for the supervisor without changing the previous verified checkpoint', async t => {
  const home = await mkdtemp(path.join(tmpdir(), 'store-os-run-health-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const checkpoint = { ownedArchives: ['synthetic.age'], suspendedForVerification: 'reviewed-synthetic' };
  const checkpointFile = path.join(home, 'state.json');
  await atomicJson(checkpointFile, checkpoint);
  const failIfConnected = () => assert.fail('capture must stop before connection');
  const lock = async () => async () => {};
  const now = new Date('2026-12-02T03:15:00Z');
  const config = { home, reviewedPreflightSha256: 'reviewed-synthetic' };
  const result = await runBackup(config, failIfConnected, now, { lock });
  assert.equal(result.suspended, true);
  const recorded = JSON.parse(await readFile(path.join(home, 'run-attempt.json'), 'utf8'));
  assert.equal(recorded.outcome, 'suspended');
  assert.equal(recorded.cycle, '2026-12-01');
  assert.ok(recorded.endAt);
  assert.deepEqual(JSON.parse(await readFile(checkpointFile, 'utf8')), checkpoint);
});
