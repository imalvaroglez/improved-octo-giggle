#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { atomicJson, DEFAULT_DESTINATION, DEFAULT_HOME, LOCAL_DESTINATION, PROD, prune, readJson } from './core.mjs';
import { ATTEMPT_FILE, captureActivity } from './capture-attempt.mjs';
import { captureEvidence, evaluateHealth, recordDelivery } from './health-state.mjs';

const exec = promisify(execFile);
const HEALTH_FILE = 'health.json';
const ICLOUD_STATUS = fileURLToPath(new URL('./icloud-status.jxa', import.meta.url));
const UPLOAD_STATES = new Set(['uploaded', 'pending', 'permission', 'inconclusive', 'failed']);
const UNKNOWN_UPLOAD = { cloud: 'inconclusive', locallyCurrent: null };
const INCIDENT_MESSAGES = {
  ARCHIVE_CORRUPT: 'El archivo del respaldo no coincide con su comprobante.',
  ARCHIVE_MISSING: 'Falta el archivo del último respaldo.',
  ARCHIVE_PERMISSION: 'macOS negó el acceso al archivo del respaldo.',
  ARCHIVE_UNCONFIRMED: 'No se pudo comprobar la integridad del archivo del respaldo.',
  BACKUP_OVERDUE: 'El último respaldo íntegro alcanzó 26 horas de antigüedad.',
  BUDGET_PRESSURE: 'El consumo se acerca a un límite. Consulta las lecturas y los bytes en el estado del respaldo.',
  CAPTURE_FAILED: 'Falló la captura del respaldo.',
  CAPTURE_INTERRUPTED: 'La captura del respaldo se interrumpió.',
  CAPTURE_NETWORK: 'La captura del respaldo falló por un problema de conexión.',
  CAPTURE_SUSPENDED: 'La captura del respaldo está suspendida.',
  CHECKPOINT_UNAVAILABLE: 'No se puede leer el estado de la captura del respaldo.',
  ICLOUD_PERMISSION: 'macOS negó el acceso al estado de iCloud.',
  ICLOUD_UNCONFIRMED: 'La subida del respaldo a iCloud sigue sin confirmarse.',
  ICLOUD_UPLOAD_FAILED: 'iCloud reportó un problema con la subida del respaldo.',
  LOCAL_ONLY_DESTINATION: 'El respaldo está guardado solo en esta Mac; no hay copia externa confirmada.',
  READ_BUDGET: 'El presupuesto de lecturas impide capturar el respaldo. Consulta el consumo y la causa.',
  STORAGE_BUDGET: 'El tamaño de Storage impide capturar el respaldo. Revisa el límite y el último consumo.',
  SCHEDULE_MISSED: 'La corrida programada del respaldo quedó pendiente.',
};
const PHASE_LABELS = { opened: 'Incidencia', reminder: 'Recordatorio', recovered: 'Incidencia resuelta. Aviso anterior' };

async function readObject(file, missingValue) {
  try {
    const value = await readJson(file);
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('INVALID_STATE');
    return value;
  } catch (error) {
    if (error.code === 'ENOENT') return missingValue;
    throw error;
  }
}

async function foundation(file) {
  const { stdout } = await exec('/usr/bin/osascript', ['-l', 'JavaScript', ICLOUD_STATUS, file], { timeout: 10000, maxBuffer: 4096 });
  return stdout;
}

export async function probeUpload(file, probe = foundation) {
  try {
    const value = JSON.parse(await probe(file));
    if (UPLOAD_STATES.has(value?.cloud) && (value.locallyCurrent === null || typeof value.locallyCurrent === 'boolean')) {
      return { cloud: value.cloud, locallyCurrent: value.locallyCurrent };
    }
  } catch { /* The helper may be inaccessible or time out. Its diagnostic can contain paths. */ }
  return UNKNOWN_UPLOAD;
}

function sameFile(a, b) {
  return a.dev === b.dev && a.ino === b.ino && a.ctimeNs === b.ctimeNs && a.mtimeNs === b.mtimeNs && a.size === b.size;
}

function accessResult(error) {
  if (['EACCES', 'EPERM'].includes(error.code)) return 'permission';
  if (error.code === 'ENOENT') return 'missing';
  if (error.code === 'ELOOP') return 'corrupt';
  return 'inconclusive';
}

export async function inspectArchive(file, expectedHash, probe = probeUpload) {
  let before;
  let firstError;
  try { before = await lstat(file, { bigint: true }); }
  catch (error) { firstError = accessResult(error); }
  if (before && !before.isFile()) return { integrity: 'corrupt', cloud: 'inconclusive' };
  let upload;
  try { upload = await probe(file); } catch { upload = UNKNOWN_UPLOAD; }
  const { cloud, locallyCurrent } = upload;
  if (locallyCurrent === false && (before || firstError === 'missing')) return { integrity: 'not-local', cloud };
  if (!before) return { integrity: firstError, cloud };

  let handle;
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if (!sameFile(before, await handle.stat({ bigint: true }))) return { integrity: 'inconclusive', cloud: 'inconclusive' };
    const hash = createHash('sha256');
    const stream = handle.createReadStream({ autoClose: false, signal: AbortSignal.timeout(60000) });
    for await (const chunk of stream) hash.update(chunk);
    if (!sameFile(before, await handle.stat({ bigint: true })) || !sameFile(before, await lstat(file, { bigint: true }))) {
      return { integrity: 'inconclusive', cloud: 'inconclusive' };
    }
    return { integrity: hash.digest('hex') === expectedHash ? 'verified' : 'corrupt', cloud };
  } catch (error) {
    return { integrity: accessResult(error), cloud };
  } finally {
    if (handle) await handle.close();
  }
}

async function notifyMac(message) {
  await exec('/usr/bin/osascript', ['-e', `display notification "${message}" with title "Respaldos de Store OS"`], {
    timeout: 10000, maxBuffer: 4096,
  });
}

function channelCode(error) {
  if (['ENETUNREACH', 'EAI_AGAIN', 'ECONNRESET', 'ECONNREFUSED', 'ENOTFOUND'].includes(error.code)) return 'CHANNEL_NETWORK';
  if (error.killed || error.code === 'ETIMEDOUT') return 'CHANNEL_TIMEOUT';
  if (['EACCES', 'EPERM'].includes(error.code)) return 'CHANNEL_PERMISSION';
  return 'CHANNEL_FAILED';
}

// launchd serializes checks for the label. Only the supervisor writes this file.
export async function monitor(config, { now = new Date(), probe = probeUpload, send = notifyMac, pruneCopies = prune } = {}) {
  const healthFile = path.join(config.home, HEALTH_FILE);
  const previous = await readObject(healthFile, {});
  const checkpoint = await readObject(path.join(config.home, 'state.json'), {}).catch(() => null);
  const attempt = await readObject(path.join(config.home, ATTEMPT_FILE), null).catch(() => null);
  const activity = captureActivity(attempt);
  const capturedAt = captureEvidence(checkpoint, now);
  const storageMode = config.storageMode ?? (config.destination === LOCAL_DESTINATION ? 'local' : 'icloud');
  const localProbe = async () => ({ cloud: 'local-only', locallyCurrent: true });
  const archive = capturedAt
    ? await inspectArchive(path.join(config.destination, checkpoint.lastArchive), checkpoint.sha256, storageMode === 'local' ? localProbe : probe)
    : undefined;
  let state = evaluateHealth({ now, checkpoint, config, archive, attempt, activity, previous });
  state.notification = { ...state.notification, enabled: config.notifications !== false };
  state.retention = previous.retention ?? null;
  if (config.preserveArchives === false && archive?.integrity === 'verified' && archive.cloud === 'uploaded' &&
      state.retention?.capturedAt !== capturedAt && Array.isArray(checkpoint.ownedArchives)) {
    let error = null;
    try { await pruneCopies(config.destination, checkpoint.ownedArchives); }
    catch (cause) { error = ['TRASH_FAILED', 'UNSAFE_RETENTION_ENTRY'].includes(cause.message) ? cause.message : 'RETENTION_FAILED'; }
    state.retention = { capturedAt, checkedAt: now.toISOString(), error };
  }
  await atomicJson(healthFile, state);
  while (state.notification.enabled && state.outbox.length) {
    const event = state.outbox[0];
    const phase = PHASE_LABELS[event.phase];
    const message = INCIDENT_MESSAGES[event.incident];
    let failure;
    try {
      if (!Object.hasOwn(PHASE_LABELS, event.phase) || !Object.hasOwn(INCIDENT_MESSAGES, event.incident)) throw new Error('UNKNOWN_EVENT');
      await send(`${phase}. ${message}`, event);
    } catch (error) { failure = channelCode(error); }
    state = recordDelivery(state, now, failure);
    await atomicJson(healthFile, state);
    if (failure) break;
  }
  return state;
}

async function main(args) {
  process.umask(0o077);
  const [action, flag, configFile, ...extra] = args;
  if (!['check', 'status', 'test-notification'].includes(action) || flag !== '--config' || !configFile || extra.length) {
    throw new Error('INVALID_HEALTH_ARGUMENTS');
  }
  const config = await readObject(configFile, null);
  const home = config.home ?? DEFAULT_HOME;
  const destination = config.destination ?? DEFAULT_DESTINATION;
  if (!path.isAbsolute(home) || !path.isAbsolute(destination)) throw new Error('INVALID_HEALTH_DIRECTORY');
  const canonicalHome = await realpath(home);
  const cloudHome = path.join(homedir(), 'Library/Mobile Documents');
  if (canonicalHome === cloudHome || canonicalHome.startsWith(cloudHome + '/') || canonicalHome === path.resolve(destination)) {
    throw new Error('INVALID_HEALTH_DIRECTORY');
  }
  if (config.projectId === PROD && destination !== DEFAULT_DESTINATION && destination !== LOCAL_DESTINATION) throw new Error('INVALID_HEALTH_DIRECTORY');
  config.storageMode = config.projectId === PROD && destination === LOCAL_DESTINATION ? 'local' : 'icloud';
  if (config.storageMode === 'local') {
    try { if ((await lstat(destination)).isSymbolicLink()) throw new Error('INVALID_HEALTH_DIRECTORY'); }
    catch (error) { if (error.message === 'INVALID_HEALTH_DIRECTORY' || !['EACCES', 'EPERM', 'ENOENT'].includes(error.code)) throw error; }
  }
  if (action === 'status') {
    const state = await readObject(path.join(canonicalHome, HEALTH_FILE), null);
    if (!state) throw new Error('HEALTH_NOT_CHECKED');
    console.log(JSON.stringify(state, null, 2));
  } else if (action === 'test-notification') {
    if (config.notifications === false) throw new Error('CHANNEL_DISABLED');
    await notifyMac('Prueba de avisos del supervisor. Confirma que recibiste este mensaje.');
  } else {
    await monitor({ ...config, home: canonicalHome, destination });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(() => {
    console.error('El supervisor de respaldos no pudo completar la operación. Revisa el estado local y la guía de respaldos.');
    process.exitCode = 1;
  });
}
