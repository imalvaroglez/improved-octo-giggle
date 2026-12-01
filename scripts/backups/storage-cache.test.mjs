import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { captureStorage, openStorageCache, storageInventory } from './storage-cache.mjs';

const bucket = 'fixture-bucket';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const metadata = (name, generation, bytes, extra) => ({ name, generation, size: String(bytes.length), ...extra });

async function workspace(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'store-os-storage-cache-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

const recycleFixture = async file => rm(file, { recursive: true, force: true });

async function snapshot(root, name, files, download, cache, recycle = recycleFixture) {
  const dir = path.join(root, name);
  await mkdir(dir);
  const result = await captureStorage(dir, storageInventory(files, 1024), { download: (entry, output) => download(entry.metadata, output), cache, recycle });
  const manifest = JSON.parse(await readFile(path.join(dir, 'storage.json')));
  const objects = await Promise.all(manifest.map(async entry => ({
    ...entry, bytes: await readFile(path.join(dir, 'objects', entry.object)),
  })));
  return { dir, result, objects };
}

test('a warm capture preserves exact bytes and fresh metadata in independent regular files', async t => {
  const root = await workspace(t);
  const cache = await openStorageCache(root, bucket);
  const raw = gzipSync('fixture');
  const file = metadata('/../a//n%2Fé?.gz', '9007199254740993', raw, { contentEncoding: 'gzip', metadata: { revision: '1' } });
  const empty = metadata('empty', '2', Buffer.alloc(0));
  const cold = await snapshot(root, 'cold', [file, empty], async (object, output) => {
    assert.equal(object.generation, object === file ? '9007199254740993' : '2');
    await writeFile(output, object === file ? raw : Buffer.alloc(0));
  }, cache);
  await cold.result.checkpoint();
  const edited = { ...file, metageneration: '2', metadata: { revision: '2' } };
  const warm = await snapshot(root, 'warm', [edited, empty], async () => assert.fail('warm capture downloaded'), cache);
  assert.equal(warm.result.cacheHits, 2);
  assert.deepEqual(warm.objects, [
    { metadata: edited, object: sha(file.name), sha256: sha(raw), bytes: raw },
    { metadata: empty, object: sha(empty.name), sha256: sha(Buffer.alloc(0)), bytes: Buffer.alloc(0) },
  ]);
  const [cacheDir] = (await readdir(root)).filter(name => name.startsWith('storage-cache-'));
  assert.equal((await stat(path.join(root, cacheDir))).mode & 0o777, 0o700);
  await rm(path.join(root, cacheDir), { recursive: true });
  assert.deepEqual(await readFile(path.join(warm.dir, 'objects', sha(file.name))), raw);
  assert.deepEqual(await readFile(path.join(cold.dir, 'objects', sha(file.name))), raw);
  assert.equal((await stat(path.join(warm.dir, 'objects', sha(file.name)))).nlink, 1);
});

test('interruption preserves earlier entries and completed downloads, and checkpoint prunes only owned obsolete entries', async t => {
  const root = await workspace(t);
  const cache = await openStorageCache(root, bucket);
  const raw = Buffer.from('abc');
  const old = metadata('changed', '11', raw);
  const deleted = metadata('deleted', '21', raw);
  const damaged = metadata('damaged', '31', raw);
  const download = async (_, output) => writeFile(output, raw);
  const cold = await snapshot(root, 'cold', [old, deleted, damaged], download, cache);
  await cold.result.checkpoint();

  const cacheDir = path.join(root, (await readdir(root)).find(name => name.startsWith('storage-cache-')));
  const entryName = file => sha(JSON.stringify([bucket, file.name, file.generation]));
  const corruptPath = path.join(cacheDir, entryName(damaged));
  const corrupt = await readFile(corruptPath);
  corrupt[corrupt.length - 1] ^= 1;
  await writeFile(corruptPath, corrupt);
  const foreign = path.join(cacheDir, '0'.repeat(64));
  await writeFile(foreign, 'foreign');
  const foreignLink = path.join(cacheDir, '1'.repeat(64));
  await symlink(foreign, foreignLink);
  const changed = { ...old, generation: '12' };
  const added = metadata('added', '41', raw);

  await assert.rejects(snapshot(root, 'interrupted', [changed, added, damaged], async (object, output) => {
    if (object === added) {
      await writeFile(output, 'a');
      throw new Error('interrupted media');
    }
    await download(object, output);
  }, cache), /interrupted media/);
  assert((await readdir(cacheDir)).includes(entryName(old)));
  assert((await readdir(cacheDir)).includes(entryName(deleted)));
  await assert.rejects(readFile(path.join(root, 'interrupted', 'storage.json')), { code: 'ENOENT' });

  const fetched = [];
  const recycled = [];
  const warm = await snapshot(root, 'changed', [changed, added, damaged], async (object, output) => {
    fetched.push(object.name);
    await download(object, output);
  }, cache, async file => {
    if (path.dirname(file) === cacheDir) recycled.push(path.basename(file));
    await recycleFixture(file);
  });
  assert.deepEqual(fetched, ['added', 'damaged']);
  assert.equal(warm.result.cacheHits, 1);
  assert.deepEqual(warm.objects.map(object => object.metadata), [changed, added, damaged]);
  assert((await readdir(cacheDir)).includes(entryName(old)));
  assert.deepEqual(recycled, []);

  await warm.result.checkpoint();
  assert.deepEqual(new Set(recycled), new Set([entryName(old), entryName(deleted)]));
  assert.deepEqual(new Set(await readdir(cacheDir)), new Set([entryName(changed), entryName(added), entryName(damaged), path.basename(foreign), path.basename(foreignLink)]));
  assert.equal(await readFile(foreignLink, 'utf8'), 'foreign');
  assert.deepEqual(await readFile(path.join(cold.dir, 'objects', sha(deleted.name))), raw);
  assert.equal((await snapshot(root, 'warm-again', [damaged], async () => assert.fail('damage was not repaired'), cache)).result.cacheHits, 1);
});

test('a foreign file at the exact cache key is left alone and cannot serve as an object', async t => {
  const root = await workspace(t);
  const cache = await openStorageCache(root, bucket);
  const cacheDir = path.join(root, (await readdir(root)).find(name => name.startsWith('storage-cache-')));
  const raw = Buffer.from('new');
  const file = metadata('fixture', '1', raw);
  const foreign = path.join(cacheDir, sha(JSON.stringify([bucket, file.name, file.generation])));
  await writeFile(foreign, 'old', { mode: 0o600 });
  const result = await snapshot(root, 'capture', [file], async (_, output) => writeFile(output, raw), cache);
  await result.result.checkpoint();
  assert.equal(await readFile(foreign, 'utf8'), 'old');
  assert.deepEqual(result.objects[0].bytes, raw);
});

test('a symlink at the private cache directory is never followed', async t => {
  const root = await workspace(t);
  const local = path.join(root, 'home');
  const other = path.join(root, 'outside');
  await mkdir(local);
  await mkdir(other);
  await symlink(other, path.join(local, `storage-cache-v1-${sha(bucket)}`));
  assert.equal(await openStorageCache(local, bucket), null);
  assert.deepEqual(await readdir(other), []);
});

test('inventory rejects duplicate names, ambiguous generation and invalid sizes before transfer', () => {
  const raw = Buffer.from('abc');
  const file = metadata('fixture', '9007199254740993', raw);
  assert.throws(() => storageInventory([file, { ...file, generation: '2' }], 1024), /INVALID_STORAGE_INVENTORY/);
  for (const generation of [undefined, 9007199254740993, '0', '', '1e3']) {
    assert.throws(() => storageInventory([{ ...file, generation }], 1024), /INVALID_STORAGE_INVENTORY/);
  }
  for (const size of [undefined, null, '-1', '1e3', '9007199254740992']) {
    assert.throws(() => storageInventory([{ ...file, size }], 1024), /INVALID_STORAGE_INVENTORY/);
  }
  assert.throws(() => storageInventory([file], 2), /STORAGE_LIMIT_EXCEEDED/);
});

test('a short download never creates a cache hit or a storage.json', async t => {
  const root = await workspace(t);
  const cache = await openStorageCache(root, bucket);
  const raw = Buffer.from('abc');
  const file = metadata('fixture', '1', raw);
  await assert.rejects(snapshot(root, 'short', [file], async (_, output) => writeFile(output, 'ab'), cache), /STORAGE_SIZE_MISMATCH/);
  await assert.rejects(readFile(path.join(root, 'short', 'storage.json')), { code: 'ENOENT' });
  const full = await snapshot(root, 'full', [file], async (_, output) => writeFile(output, raw), cache);
  assert.equal(full.result.cacheHits, 0);
  assert.deepEqual(full.objects[0].bytes, raw);
  const uncached = await snapshot(root, 'uncached', [file], async (_, output) => writeFile(output, raw));
  assert.deepEqual(uncached.objects, full.objects);
});

test('a capture cannot replace files in a prior snapshot directory', async t => {
  const root = await workspace(t);
  const first = Buffer.from('old');
  const file = metadata('fixture', '1', first);
  const prior = await snapshot(root, 'prior', [file], async (_, output) => writeFile(output, first));
  const inventory = storageInventory([{ ...file, generation: '2' }], 1024);
  await assert.rejects(captureStorage(prior.dir, inventory, {
    download: async (_, output) => writeFile(output, 'new'),
    recycle: recycleFixture,
  }), { code: 'EEXIST' });
  assert.deepEqual(await readFile(path.join(prior.dir, 'objects', sha(file.name))), first);
});
