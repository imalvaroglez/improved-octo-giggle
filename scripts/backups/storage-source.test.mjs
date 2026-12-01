import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { CRC32C } from '@google-cloud/storage';
import { storageInventory } from './storage-cache.mjs';
import { createStorageSource } from './storage-source.mjs';

const endpoint = 'https://fixture.invalid/storage/v1';
const bucket = 'fixture-bucket';

function fixture(request) {
  return createStorageSource({ endpoint, bucket, request, getHeaders: async () => ({}), crc32c: () => new CRC32C() });
}
function response(statusCode, chunks, headers = {}) {
  return Object.assign(Readable.from(chunks), { statusCode, headers });
}
function page(items, nextPageToken) {
  return response(200, [Buffer.from(JSON.stringify({ kind: 'storage#objects', items, nextPageToken }))]);
}
async function destination(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'store-os-storage-source-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return path.join(dir, 'object');
}
function entry(name, generation, bytes) {
  const crc = new CRC32C();
  crc.update(bytes);
  return storageInventory([{ name, generation, size: String(bytes.length), crc32c: crc.toString() }]).entries[0];
}

test('uses active-object pagination and counts every dispatched list, including an empty page', async () => {
  const paths = [];
  const source = fixture(async url => {
    paths.push(url);
    return paths.length === 1 ? page([], 'opaque+?=/ token') : page([{ name: 'fixture', size: '3' }]);
  });
  assert.deepEqual(await source.list(), [{ name: 'fixture', size: '3' }]);
  assert.deepEqual(paths, [
    `${endpoint}/b/fixture-bucket/o?maxResults=500`,
    `${endpoint}/b/fixture-bucket/o?maxResults=500&pageToken=opaque%2B%3F%3D%2F+token`,
  ]);
  assert.deepEqual(source.usage, { listRequests: 2, getRequests: 0, downloadedObjects: 0, downloadedBytes: 0, retries: 0 });
});

test('rejects an invalid or repeating continuation without treating it as the end', async () => {
  const repeated = fixture(async () => page([], 'again'));
  await assert.rejects(repeated.list(), /INVALID_STORAGE_PAGE/);
  assert.equal(repeated.usage.listRequests, 2);
  const malformed = fixture(async () => response(200, [Buffer.from('{"error": true}')]));
  await assert.rejects(malformed.list(), /INVALID_STORAGE_PAGE/);
});

test('pins the full generation and preserves raw gzip bytes and arbitrary object names', async t => {
  const bytes = gzipSync('synthetic');
  const object = entry('/some//a%2Fé?#.gz', '9007199254740993', bytes);
  const source = fixture(async (url, headers) => {
    assert.equal(url, `${endpoint}/b/fixture-bucket/o/%2Fsome%2F%2Fa%252F%C3%A9%3F%23.gz?alt=media&generation=9007199254740993`);
    assert.equal(headers['Accept-Encoding'], 'gzip');
    return response(200, [bytes.subarray(0, 8), bytes.subarray(8)], { 'content-encoding': 'gzip', 'x-goog-generation': '9007199254740993' });
  });
  const output = await destination(t);
  await source.download(object, output);
  assert.deepEqual(await readFile(output), bytes);
  assert.deepEqual(source.usage, { listRequests: 0, getRequests: 1, downloadedObjects: 1, downloadedBytes: bytes.length, retries: 0 });
});

test('counts partial media and failed GETs without retrying or counting unverified objects', async t => {
  const object = entry('fixture', '3', Buffer.from('abcdef'));
  const output = await destination(t);
  const interrupted = fixture(async () => response(200, (async function* () {
    yield Buffer.from('abc');
    throw new Error('fixture connection reset');
  })()));
  await assert.rejects(interrupted.download(object, output), /fixture connection reset/);
  assert.deepEqual(interrupted.usage, { listRequests: 0, getRequests: 1, downloadedObjects: 0, downloadedBytes: 3, retries: 0 });
  const gone = fixture(async () => response(404, [Buffer.from('object not found')]));
  await assert.rejects(gone.download(object, output), /CLOUD_HTTP_404/);
  assert.equal(gone.usage.getRequests, 1);
  assert.equal(gone.usage.downloadedBytes, 0);
});

test('rejects a different returned generation, incorrect CRC32C and overlong media', async t => {
  const object = entry('fixture', '3', Buffer.from('abc'));
  const output = await destination(t);
  const files = [
    [response(200, [Buffer.from('abc')], { 'x-goog-generation': '4' }), /STORAGE_GENERATION_MISMATCH/, 0],
    [response(200, [Buffer.from('bad')]), /STORAGE_CHECKSUM_MISMATCH/, 3],
    [response(200, [Buffer.from('abcd')]), /STORAGE_SIZE_MISMATCH/, 4],
  ];
  for (const [reply, error, observedBytes] of files) {
    const source = fixture(async () => reply);
    await assert.rejects(source.download(object, output), error);
    assert.equal(source.usage.downloadedBytes, observedBytes);
    assert.equal(source.usage.downloadedObjects, 0);
    await rm(output, { force: true });
  }
});
