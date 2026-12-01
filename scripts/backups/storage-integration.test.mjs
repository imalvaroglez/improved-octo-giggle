import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { CRC32C } from '@google-cloud/storage';
import { capture, EMULATORS, restore } from './cloud.mjs';
import { DEV, manifest, sha256, verifyDirectory } from './core.mjs';
import { openStorageCache, storageInventory } from './storage-cache.mjs';
import { createStorageSource } from './storage-source.mjs';

const config = { projectId: DEV, bucket: `${DEV}.firebasestorage.app`, maxStorageBytes: 1024 };
const rootDocumentPath = `projects/${DEV}/databases/(default)/documents`;
const docs = [{ path: 'fixtures/one', fields: { label: { stringValue: 'synthetic' } } }];
const users = [{ uid: 'fixture-user', displayName: 'Synthetic user', email: 'fixture@example.test' }];
const authConfig = { hashConfig: { algorithm: 'SCRYPT', rounds: 8, memoryCost: 14 }, emulator: true };

function object(name, generation, bytes, extra = {}) {
  const crc = new CRC32C();
  crc.update(bytes);
  return { bytes, metadata: { name, generation, size: String(bytes.length), crc32c: crc.toString(), ...extra } };
}

function fixtureSource(objects, interruptedName) {
  const byName = new Map(objects.map(entry => [entry.metadata.name, entry]));
  const metadata = objects.map(entry => entry.metadata);
  const storage = createStorageSource({
    endpoint: 'https://fixture.invalid/storage/v1', bucket: config.bucket,
    crc32c: () => new CRC32C(), getHeaders: async () => ({}),
    request: async url => {
      const request = new URL(url);
      if (!request.searchParams.has('alt')) {
        const second = request.searchParams.has('pageToken');
        const page = { kind: 'storage#objects', items: second ? metadata.slice(2) : metadata.slice(0, 2), ...(!second && { nextPageToken: 'second' }) };
        return Object.assign(Readable.from([Buffer.from(JSON.stringify(page))]), { statusCode: 200 });
      }
      const name = decodeURIComponent(request.pathname.split('/').at(-1));
      const entry = byName.get(name);
      assert.equal(request.searchParams.get('generation'), entry.metadata.generation);
      const stream = name === interruptedName ? (async function* () {
        yield entry.bytes.subarray(0, 2);
        throw new Error('FIXTURE_INTERRUPTION');
      })() : [entry.bytes];
      return Object.assign(Readable.from(stream), { statusCode: 200, headers: { 'x-goog-generation': entry.metadata.generation } });
    },
  });
  return { storage, documents: async () => docs, users: async () => users, authConfig: async () => authConfig };
}

function inMemoryRestoreTarget() {
  let documents = [];
  let accounts = [];
  const objects = new Map();
  return {
    root: rootDocumentPath,
    base: 'http://fixture.invalid/v1',
    documents: async () => documents,
    users: async () => accounts,
    files: async () => [...objects.values()].map(entry => entry.metadata),
    request: async (_, { writes }) => {
      documents = writes.map(({ update }) => ({ path: update.name.slice(rootDocumentPath.length + 1), fields: update.fields }));
    },
    auth: { importUsers: async records => { accounts = records; return { failureCount: 0 }; } },
    bucket: {
      upload: async (file, { destination, metadata }) => {
        objects.set(destination, { metadata: { name: destination, ...metadata }, bytes: await readFile(file) });
      },
      file: name => ({ download: async () => [objects.get(name).bytes] }),
    },
    objects,
  };
}

test('cold, warm and interrupted mixed captures report actual traffic and both generations restore without cache', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'store-os-storage-integration-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cache = await openStorageCache(root, config.bucket);
  const gz = object('/a//b%2F?.gz', '9007199254740993', gzipSync('archived gzip'), { contentEncoding: 'gzip', metadata: { note: 'original' } });
  const old = object('modified', '11', Buffer.from('old!'));
  const gone = object('deleted', '21', Buffer.from('gone'));
  const damaged = object('damaged', '31', Buffer.from('safe'));
  const initial = [gz, old, gone, damaged];
  const changed = object(old.metadata.name, '12', Buffer.from('new!'));
  const added = object('added', '41', Buffer.from('plus+'));
  const edit = { ...gz, metadata: { ...gz.metadata, metadata: { note: 'edited' } } };
  const mixed = [edit, changed, added, damaged];

  async function run(label, objects, expectUsage, hits, failAt) {
    const dir = path.join(root, label);
    await mkdir(dir);
    const client = fixtureSource(objects, failAt);
    const start = performance.now();
    const inventory = storageInventory(await client.storage.list(), config.maxStorageBytes);
    const pending = capture(client, config, dir, undefined, { inventory, cache, recycle: file => rm(file, { recursive: true, force: true }) });
    if (failAt) {
      await assert.rejects(pending, /FIXTURE_INTERRUPTION/);
      await assert.rejects(readFile(path.join(dir, 'storage.json')), { code: 'ENOENT' });
    } else {
      const { storageCheckpoint, storageCacheHits, ...details } = await pending;
      assert.equal(storageCacheHits, hits);
      await manifest(dir, { projectId: config.projectId, bucket: config.bucket, ...details });
      await verifyDirectory(dir);
      await storageCheckpoint();
    }
    const { listRequests, getRequests, downloadedObjects, downloadedBytes, retries } = client.storage.usage;
    assert.deepEqual([listRequests, getRequests, downloadedObjects, downloadedBytes, retries], expectUsage);
    t.diagnostic(`${label}: LIST=${listRequests} GET=${getRequests} operations=${listRequests + getRequests} verified=${downloadedObjects} bytes=${downloadedBytes} retries=${retries} timeMs=${(performance.now() - start).toFixed(1)}`);
    return dir;
  }

  const cold = await run('cold', initial, [2, 4, 4, gz.bytes.length + 12, 0], 0);
  await run('warm', initial, [2, 0, 0, 0, 0], 4);
  const cacheDir = (await readdir(root)).find(name => name.startsWith('storage-cache-'));
  const cachePath = path.join(root, cacheDir);
  const key = sha256(JSON.stringify([config.bucket, damaged.metadata.name, damaged.metadata.generation]));
  const damagedPath = path.join(cachePath, key);
  const local = await readFile(damagedPath);
  local[local.length - 1] ^= 1;
  await writeFile(damagedPath, local);
  await run('mixed-interrupted', mixed, [2, 2, 1, 6, 0], 1, added.metadata.name);
  const newer = await run('mixed-resumed', mixed, [2, 2, 2, 9, 0], 2);
  await rm(cachePath, { recursive: true });

  const previous = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.includes('EMULATOR')));
  t.after(() => {
    for (const key of Object.keys(EMULATORS)) delete process.env[key];
    Object.assign(process.env, previous);
  });
  for (const key of Object.keys(previous)) delete process.env[key];
  Object.assign(process.env, EMULATORS);
  for (const [dir, expected] of [[cold, initial], [newer, mixed]]) {
    const target = inMemoryRestoreTarget();
    const verified = await verifyDirectory(dir);
    assert.equal((await restore(target, config, dir, verified)).verified, true);
    assert.deepEqual([...target.objects.keys()], expected.map(entry => entry.metadata.name));
    for (const entry of expected) {
      const actual = target.objects.get(entry.metadata.name);
      assert.deepEqual(actual.bytes, entry.bytes);
      assert.equal(actual.metadata.contentEncoding, entry.metadata.contentEncoding);
      assert.deepEqual(actual.metadata.metadata, entry.metadata.metadata);
    }
    assert.deepEqual((JSON.parse(await readFile(path.join(dir, 'storage.json')))).map(entry => entry.metadata), expected.map(entry => entry.metadata));
    assert.deepEqual(await target.documents(), docs);
    assert.equal((await target.users())[0].uid, users[0].uid);
  }
});
