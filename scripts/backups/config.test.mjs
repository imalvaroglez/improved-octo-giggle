import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from './cli.mjs';
import { DEFAULT_DESTINATION, DEFAULT_HOME, LOCAL_DESTINATION, PROD } from './core.mjs';

async function configFile(destination) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'backup-config-'));
  const file = path.join(directory, 'config.json');
  await writeFile(file, JSON.stringify({
    projectId: PROD, destination, home: DEFAULT_HOME,
    age: '/opt/homebrew/bin/age', recipient: `age1${'a'.repeat(58)}`,
  }));
  return { file, cleanup: () => rm(directory, { recursive: true, force: true }) };
}

test('production config accepts the explicitly approved local backup directory', async t => {
  const fixture = await configFile(LOCAL_DESTINATION);
  t.after(fixture.cleanup);
  assert.equal((await loadConfig(fixture.file)).destination, LOCAL_DESTINATION);
});

test('production config keeps iCloud compatibility and rejects unapproved destinations', async t => {
  const icloud = await configFile(DEFAULT_DESTINATION);
  t.after(icloud.cleanup);
  assert.equal((await loadConfig(icloud.file)).destination, DEFAULT_DESTINATION);

  const arbitrary = await configFile(path.join(os.tmpdir(), 'unapproved-backup-destination'));
  t.after(arbitrary.cleanup);
  await assert.rejects(loadConfig(arbitrary.file), { message: 'INVALID_DESTINATION' });
});
