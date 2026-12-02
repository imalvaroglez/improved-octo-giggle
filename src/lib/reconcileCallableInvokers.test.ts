import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
// @ts-expect-error -- ESM Node script without declaration file
import { ALLOWED_PROJECTS, buildUpdatedPolicy, parseArgs, reconcileServiceInvoker, toCloudRunServiceName } from '../../scripts/reconcile-callable-invokers.mjs';

describe('reconcile-callable-invokers', () => {
  it('only allows store-os-dev and store-os-f7cf8', () => {
    expect(ALLOWED_PROJECTS).toEqual(['store-os-dev', 'store-os-f7cf8']);
    expect(() =>
      parseArgs(['--project', 'other-project', '--region', 'us-east1', '--functions', 'importPurchasePdf']),
    ).toThrow(/Proyecto no permitido/);
  });

  it('rejects empty or invalid function lists fail-closed', () => {
    expect(() =>
      parseArgs(['--project', 'store-os-dev', '--region', 'us-east1', '--functions', '']),
    ).toThrow(/Lista de funciones/);
    expect(() =>
      parseArgs(['--project', 'store-os-dev', '--region', 'us-east1', '--functions', 'bad/name']),
    ).toThrow(/Nombre de función inválido/);
  });

  it('normalizes callable names to Cloud Run lowercase service names', () => {
    expect(toCloudRunServiceName('importPurchasePdf')).toBe('importpurchasepdf');
    expect(toCloudRunServiceName('applyCredit')).toBe('applycredit');
  });

  it('adds roles/run.invoker for allUsers when policy is empty, preserving etag', () => {
    const result = buildUpdatedPolicy({ etag: 'ACAB' });
    expect(result.changed).toBe(true);
    expect(result.policy).toEqual({
      etag: 'ACAB',
      bindings: [{ role: 'roles/run.invoker', members: ['allUsers'] }],
    });
  });

  it('preserves existing bindings and adds allUsers to roles/run.invoker', () => {
    const result = buildUpdatedPolicy({
      etag: 'etag-1',
      version: 1,
      bindings: [
        { role: 'roles/run.admin', members: ['serviceAccount:ci@example.iam.gserviceaccount.com'] },
        { role: 'roles/run.invoker', members: ['serviceAccount:caller@example.iam.gserviceaccount.com'] },
      ],
    });
    expect(result.changed).toBe(true);
    expect(result.policy.bindings).toEqual([
      { role: 'roles/run.admin', members: ['serviceAccount:ci@example.iam.gserviceaccount.com'] },
      {
        role: 'roles/run.invoker',
        members: ['serviceAccount:caller@example.iam.gserviceaccount.com', 'allUsers'],
      },
    ]);
  });

  it('is a strict no-op (idempotent) when allUsers already has roles/run.invoker', () => {
    const existing = {
      etag: 'etag-2',
      version: 1,
      bindings: [{ role: 'roles/run.invoker', members: ['allUsers'] }],
    };
    const result = buildUpdatedPolicy(existing);
    expect(result.changed).toBe(false);
    expect(result.policy).toEqual(existing);
  });

  it('calls setIamPolicy only when binding is missing and skips on second idempotent run', async () => {
    const fetchMock = vi
      .fn()
      // 1st run: getIamPolicy returns empty policy
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ etag: 'ACAB' }),
      })
      // 1st run: setIamPolicy succeeds
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          etag: 'BwZnew=',
          bindings: [{ role: 'roles/run.invoker', members: ['allUsers'] }],
        }),
      })
      // 2nd run: getIamPolicy already includes allUsers
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          etag: 'BwZnew=',
          bindings: [{ role: 'roles/run.invoker', members: ['allUsers'] }],
        }),
      });

    const first = await reconcileServiceInvoker({
      project: 'store-os-dev',
      region: 'us-east1',
      fnName: 'importPurchasePdf',
      accessToken: 'fake-token',
      fetchImpl: fetchMock,
    });
    expect(first).toEqual({ fnName: 'importPurchasePdf', service: 'importpurchasepdf', status: 'reconciled' });

    const second = await reconcileServiceInvoker({
      project: 'store-os-dev',
      region: 'us-east1',
      fnName: 'importPurchasePdf',
      accessToken: 'fake-token',
      fetchImpl: fetchMock,
    });
    expect(second).toEqual({ fnName: 'importPurchasePdf', service: 'importpurchasepdf', status: 'already-present' });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('ci.yml pins firebase-tools@15.37.0 and invokes reconcile-callable-invokers.mjs with the exact deployed callables', () => {
    const ciPath = resolve(__dirname, '../../.github/workflows/ci.yml');
    const ci = readFileSync(ciPath, 'utf8');
    expect(ci).toContain('npm i -g firebase-tools@15.37.0');
    expect(ci).toContain('node scripts/reconcile-callable-invokers.mjs');

    const deployMatch = ci.match(/firebase deploy --only (functions:[^\s\\]+)/);
    const reconcileMatch = ci.match(/reconcile-callable-invokers\.mjs[^\n]*--functions\s+([A-Za-z0-9_,]+)/);
    expect(deployMatch).toBeTruthy();
    expect(reconcileMatch).toBeTruthy();

    const deployed = deployMatch![1]
      .split(',')
      .map((s) => s.replace(/^functions:/, ''))
      .sort();
    const reconciled = reconcileMatch![1].split(',').sort();
    expect(reconciled).toEqual(deployed);
  });
});
