import { constants, createReadStream, createWriteStream } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, readdir, rename, rmdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileHash, json, privateDirectory, sha256 } from './core.mjs';
import { trash } from './trash.mjs';

const hexSha256 = /^[a-f0-9]{64}$/;
const signature = 'store-os-storage-v1:';
const headerSize = signature.length + 64 + 1 + 64 + 1;

function decimal(value) {
  if (Number.isSafeInteger(value) && value >= 0) return String(value);
  return typeof value === 'string' && /^(?:0|[1-9][0-9]*)$/.test(value) ? value : '';
}

export function storageInventory(files, maxStorageBytes = Infinity) {
  const names = new Set();
  let bytes = 0;
  const entries = files.map(metadata => {
    const name = metadata?.name;
    const generation = decimal(metadata?.generation);
    const size = Number(decimal(metadata?.size) || NaN);
    if (typeof name !== 'string' || !name || names.has(name) || !generation || generation === '0' || !Number.isSafeInteger(size)) {
      throw new Error('INVALID_STORAGE_INVENTORY');
    }
    names.add(name);
    bytes += size;
    if (!Number.isSafeInteger(bytes) || bytes > maxStorageBytes) throw new Error('STORAGE_LIMIT_EXCEEDED');
    return { metadata, generation, size };
  });
  return { entries, bytes };
}

async function cacheDirectoryIsPrivate(directory) {
  try {
    const info = await lstat(directory);
    return info.isDirectory() && (info.mode & 0o7777) === 0o700;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

export async function openStorageCache(home, bucket) {
  // The caller owns the private, validated backup home and holds the backup lock.
  const directory = path.join(home, `storage-cache-v1-${sha256(bucket)}`);
  try { await mkdir(directory, { mode: 0o700 }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  return await cacheDirectoryIsPrivate(directory) ? { directory, bucket } : null;
}

async function inspectEntry(directory, key) {
  const name = path.join(directory, key);
  let handle;
  let keepOpen = false;
  try {
    handle = await open(name, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1 || (info.mode & 0o7777) !== 0o600) return {};
    const header = Buffer.alloc(headerSize);
    await handle.read(header, 0, header.length, 0);
    const prefix = `${signature}${key}:`;
    if (!header.subarray(0, prefix.length).equals(Buffer.from(prefix))) return {};
    const digest = header.subarray(prefix.length, -1).toString('latin1');
    keepOpen = true;
    return { handle, digest, size: info.size - headerSize, name };
  } catch (error) {
    if (error.code === 'ENOENT') return { missing: true };
    if (error.code === 'ELOOP') return {};
    throw error;
  } finally {
    if (!keepOpen) await handle?.close();
  }
}

async function writeCacheEntry(output, temporary, name, key, digest) {
  async function* contents() {
    yield Buffer.from(`${signature}${key}:${digest}\n`);
    yield* createReadStream(output);
  }
  await pipeline(contents(), createWriteStream(temporary, { mode: 0o600, flags: 'wx' }));
  await rename(temporary, name);
}

async function pruneCache(directory, live, recycle) {
  if (!await cacheDirectoryIsPrivate(directory)) return;
  for (const key of await readdir(directory)) {
    if (!hexSha256.test(key) || live.has(key)) continue;
    const { handle, name } = await inspectEntry(directory, key);
    if (!handle) continue;
    await handle.close();
    await recycle(name);
  }
}

export async function captureStorage(dir, inventory, { download, cache, recycle = trash }) {
  const objectsDir = path.join(dir, 'objects');
  await privateDirectory(objectsDir);
  const directory = cache && await cacheDirectoryIsPrivate(cache.directory) ? cache.directory : null;
  const staging = await mkdtemp(path.join(dir, '.storage-'));
  const temporary = path.join(staging, 'object');
  const cacheTemp = path.join(staging, 'cache-entry');
  const storageJson = path.join(staging, 'storage.json');
  const live = new Set();
  const objects = [];
  let cacheHits = 0;
  try {
    for (const entry of inventory.entries) {
      const { metadata, generation, size } = entry;
      const object = sha256(metadata.name);
      const output = path.join(objectsDir, object);
      const key = directory ? sha256(JSON.stringify([cache.bucket, metadata.name, generation])) : null;
      const cached = key ? await inspectEntry(directory, key) : {};
      const canReuse = cached.handle && cached.size === size && hexSha256.test(cached.digest);
      let digest;
      try {
        if (canReuse) {
          await pipeline(cached.handle.createReadStream({ start: headerSize, autoClose: false }), createWriteStream(temporary, { flags: 'wx', mode: 0o600 }));
          if ((await stat(temporary)).size === size && await fileHash(temporary) === cached.digest) {
            digest = cached.digest;
            cacheHits += 1;
          }
        }
      } finally { await cached.handle?.close(); }

      if (!digest) {
        if (canReuse) await recycle(temporary);
        await download(entry, temporary);
        if ((await stat(temporary)).size !== size) throw new Error('STORAGE_SIZE_MISMATCH');
        digest = await fileHash(temporary);
        if (cached.handle || cached.missing) {
          await writeCacheEntry(temporary, cacheTemp, path.join(directory, key), key, digest);
        }
      }

      await rename(temporary, output);
      if (key) live.add(key);
      objects.push({ metadata, object, sha256: digest });
    }
    await json(storageJson, objects);
    await rename(storageJson, path.join(dir, 'storage.json'));
  } finally {
    try { await rmdir(staging); }
    catch (error) {
      if (error.code !== 'ENOENT') await recycle(staging);
    }
  }
  return {
    objects: objects.length,
    storageBytes: inventory.bytes,
    cacheHits,
    // The caller may recycle only after publishing and recording a verified archive.
    checkpoint: async () => { if (directory) await pruneCache(directory, live, recycle); },
  };
}
