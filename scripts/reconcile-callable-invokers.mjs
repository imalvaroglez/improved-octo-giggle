#!/usr/bin/env node
/**
 * Reconciles Cloud Run IAM `roles/run.invoker` (`allUsers`) for an explicit,
 * authorized list of Firebase v2 `onCall` callable functions.
 *
 * Why this exists (#681):
 *   `firebase-functions@7.4.0` does not emit `invoker` in `onCall.__endpoint`
 *   and `firebase-tools@15.37.0` does not restore a missing `allUsers` invoker
 *   binding when updating an existing Gen 2 `onCall` service (firebase-tools#8984).
 *   Without `roles/run.invoker` (`allUsers`), Cloud Run rejects requests at the
 *   HTTP edge with 403 HTML before Firebase's callable protocol / Auth checks run.
 *
 * Security boundaries:
 *   - Only operates on `store-os-dev` and `store-os-f7cf8`.
 *   - Only touches the explicitly passed `--functions` services (never project-level IAM).
 *   - Preserves all existing bindings and `etag`; strict no-op when `allUsers` is present.
 *   - Zero recurring cost.
 */
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ALLOWED_PROJECTS = ['store-os-dev', 'store-os-f7cf8'];
const INVOKER_ROLE = 'roles/run.invoker';
const PUBLIC_MEMBER = 'allUsers';
const FN_NAME_RE = /^[A-Za-z][A-Za-z0-9_-]*$/;

export function toCloudRunServiceName(fnName) {
  return String(fnName).toLowerCase();
}

export function parseArgs(argv) {
  const opts = { project: '', region: 'us-east1', functions: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--project') {
      opts.project = argv[++i] ?? '';
    } else if (arg === '--region') {
      opts.region = argv[++i] ?? '';
    } else if (arg === '--functions') {
      const raw = argv[++i] ?? '';
      opts.functions = raw
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    } else {
      throw new Error(`Argumento desconocido: ${arg}`);
    }
  }
  if (!ALLOWED_PROJECTS.includes(opts.project)) {
    throw new Error(
      `Proyecto no permitido: "${opts.project}". Solo se permiten: ${ALLOWED_PROJECTS.join(', ')}.`,
    );
  }
  if (!opts.region || !/^[a-z0-9-]+$/.test(opts.region)) {
    throw new Error(`Región inválida: "${opts.region}".`);
  }
  if (opts.functions.length === 0) {
    throw new Error('Lista de funciones vacía: pasa --functions fn1,fn2,...');
  }
  for (const fn of opts.functions) {
    if (!FN_NAME_RE.test(fn)) {
      throw new Error(`Nombre de función inválido: "${fn}".`);
    }
  }
  return opts;
}

export function buildUpdatedPolicy(currentPolicy) {
  const policy = currentPolicy ? structuredClone(currentPolicy) : {};
  const bindings = Array.isArray(policy.bindings) ? policy.bindings : [];
  const invokerBinding = bindings.find((b) => b.role === INVOKER_ROLE);

  if (invokerBinding) {
    const members = Array.isArray(invokerBinding.members) ? invokerBinding.members : [];
    if (members.includes(PUBLIC_MEMBER)) {
      return { changed: false, policy: currentPolicy };
    }
    invokerBinding.members = [...members, PUBLIC_MEMBER];
  } else {
    bindings.push({ role: INVOKER_ROLE, members: [PUBLIC_MEMBER] });
  }

  policy.bindings = bindings;
  return { changed: true, policy };
}

export async function reconcileServiceInvoker({
  project,
  region,
  fnName,
  accessToken,
  fetchImpl = globalThis.fetch,
}) {
  const service = toCloudRunServiceName(fnName);
  const baseUrl = `https://run.googleapis.com/v1/projects/${encodeURIComponent(project)}/locations/${encodeURIComponent(region)}/services/${encodeURIComponent(service)}`;
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    'Content-Type': 'application/json',
  };

  const getRes = await fetchImpl(`${baseUrl}:getIamPolicy`, { method: 'GET', headers });
  if (!getRes.ok) {
    const body = typeof getRes.text === 'function' ? await getRes.text() : '';
    throw new Error(`getIamPolicy falló para ${service} (${project}): HTTP ${getRes.status} ${body.slice(0, 200)}`);
  }
  const currentPolicy = await getRes.json();
  const { changed, policy } = buildUpdatedPolicy(currentPolicy);
  if (!changed) {
    return { fnName, service, status: 'already-present' };
  }

  const setRes = await fetchImpl(`${baseUrl}:setIamPolicy`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ policy }),
  });
  if (!setRes.ok) {
    const body = typeof setRes.text === 'function' ? await setRes.text() : '';
    throw new Error(`setIamPolicy falló para ${service} (${project}): HTTP ${setRes.status} ${body.slice(0, 200)}`);
  }
  return { fnName, service, status: 'reconciled' };
}

async function resolveAccessToken() {
  const refreshToken = process.env.FIREBASE_TOKEN;
  if (refreshToken) {
    const npmRoot = execFileSync('npm', ['root', '-g'], { encoding: 'utf8' }).trim();
    const require = createRequire(import.meta.url);
    const auth = require(path.join(npmRoot, 'firebase-tools', 'lib', 'auth.js'));
    const tokenRes = await auth.getAccessToken(refreshToken, [
      'https://www.googleapis.com/auth/cloud-platform',
    ]);
    if (!tokenRes?.access_token) {
      throw new Error('No se pudo obtener access_token desde FIREBASE_TOKEN.');
    }
    return tokenRes.access_token;
  }
  const gcloudToken = execFileSync('gcloud', ['auth', 'print-access-token'], {
    encoding: 'utf8',
  }).trim();
  if (!gcloudToken) {
    throw new Error('No se encontró FIREBASE_TOKEN ni sesión activa de gcloud.');
  }
  return gcloudToken;
}

async function main() {
  const { project, region, functions: fnList } = parseArgs(process.argv.slice(2));
  const accessToken = await resolveAccessToken();
  for (const fnName of fnList) {
    const res = await reconcileServiceInvoker({ project, region, fnName, accessToken });
    if (res.status === 'reconciled') {
      console.log(`✓ ${fnName} (${res.service}) en ${project}: roles/run.invoker (allUsers) reconciliado`);
    } else {
      console.log(`✓ ${fnName} (${res.service}) en ${project}: roles/run.invoker (allUsers) ya presente (no-op)`);
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(`::error::${err.message}`);
    process.exit(1);
  });
}
