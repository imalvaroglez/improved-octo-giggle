import { createWriteStream } from 'node:fs';
import { get as httpGet } from 'node:http';
import { get as httpsGet } from 'node:https';
import { text } from 'node:stream/consumers';
import { pipeline } from 'node:stream/promises';

function get(url, headers) {
  const request = url.startsWith('https:') ? httpsGet : httpGet;
  // Native GET, with no redirects, automatic retries, or transparent decoding.
  return new Promise((resolve, reject) => {
    request(url, { headers, agent: false, signal: AbortSignal.timeout(120_000) }, resolve).once('error', reject);
  });
}

export function createStorageSource({ endpoint, bucket, getHeaders, crc32c, request = get }) {
  const objectsUrl = `${endpoint}/b/${encodeURIComponent(bucket)}/o`;
  const usage = { listRequests: 0, getRequests: 0, downloadedObjects: 0, downloadedBytes: 0, retries: 0 };

  async function read(url, operation, extraHeaders) {
    const headers = { ...await getHeaders(), ...extraHeaders };
    usage[operation] += 1;
    const response = await request(url, headers);
    if (response.statusCode !== 200) {
      response.destroy();
      throw new Error(`CLOUD_HTTP_${response.statusCode}`);
    }
    return response;
  }

  async function list() {
    const files = [];
    const seen = new Set();
    const query = new URLSearchParams({ maxResults: '500' });
    while (true) {
      const response = await read(`${objectsUrl}?${query}`, 'listRequests');
      const page = JSON.parse(await text(response));
      if (page?.kind !== 'storage#objects' || ('items' in page && !Array.isArray(page.items))) throw new Error('INVALID_STORAGE_PAGE');
      for (const item of page.items ?? []) files.push(item);
      const token = page.nextPageToken;
      if (token === undefined || token === '') return files;
      if (typeof token !== 'string' || seen.has(token)) throw new Error('INVALID_STORAGE_PAGE');
      seen.add(token);
      query.set('pageToken', token);
    }
  }

  async function download({ metadata, generation, size }, output) {
    if (typeof metadata.crc32c !== 'string' || !/^[A-Za-z0-9+/]{6}==$/.test(metadata.crc32c)) throw new Error('STORAGE_CHECKSUM_REQUIRED');
    const checksum = crc32c();
    const query = new URLSearchParams({ alt: 'media', generation });
    const response = await read(`${objectsUrl}/${encodeURIComponent(metadata.name)}?${query}`, 'getRequests', { 'Accept-Encoding': 'gzip', 'Cache-Control': 'no-store' });
    const receivedGeneration = response.headers['x-goog-generation'];
    if (receivedGeneration !== undefined && receivedGeneration !== generation) {
      response.destroy();
      throw new Error('STORAGE_GENERATION_MISMATCH');
    }
    let bytes = 0;
    await pipeline(response, async function* (chunks) {
      for await (const chunk of chunks) {
        bytes += chunk.length;
        usage.downloadedBytes += chunk.length;
        if (bytes > size) throw new Error('STORAGE_SIZE_MISMATCH');
        checksum.update(chunk);
        yield chunk;
      }
    }, createWriteStream(output, { flags: 'wx', mode: 0o600 }));
    if (bytes !== size) throw new Error('STORAGE_SIZE_MISMATCH');
    if (!checksum.validate(metadata.crc32c)) throw new Error('STORAGE_CHECKSUM_MISMATCH');
    usage.downloadedObjects += 1;
  }

  return { list, download, usage };
}
