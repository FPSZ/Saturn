import { expect, it, vi } from 'vitest';
import { defineSaturnPlugin } from '@saturn-universe/plugin-sdk';
import type { RunConfig, RunId } from '@saturn-universe/core';
import { contributionIdentity } from './plugin-contributions.js';
import { dependencyKeys, PluginLifecycle } from './plugin-lifecycle.js';
import type { PluginContributions } from './plugin-contributions.js';

const plugin = {
  config: undefined,
  descriptor: defineSaturnPlugin({ id: 'lifecycle-test', version: '1', setup() {} }),
};

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

it('compares full scoped identities, including admission-time worker bindings', () => {
  const worker = { id: 'some-context', version: '1', scopeKey: 'role:worker' };
  const config = {
    model: { profileRef: 'model@1' },
    pluginBindings: {
      tools: [],
      contextProviders: [],
      hooks: [],
      derived: [
        {
          role: 'worker',
          bindings: { tools: [], contextProviders: [worker], hooks: [] },
        },
      ],
    },
  } as unknown as RunConfig;
  const keys = dependencyKeys({ configs: [config], tools: [] });
  expect(keys).toContain(contributionIdentity({ kind: 'context', ...worker }));
  expect(keys).not.toContain(contributionIdentity({ kind: 'context', ...worker, scopeKey: 'role:main' }));
  expect(keys).not.toContain(contributionIdentity({ kind: 'context', ...worker, version: '2' }));
});

it('fails closed on storage errors and waits for memory work even after durable dependencies clear', async () => {
  const runDependencies = vi.fn(async (_runs: readonly RunId[]) => ({ configs: [], tools: [] }));
  const rootLogger = { info: vi.fn(), error: vi.fn() };
  const release = vi.fn();
  const clean = vi.fn(async () => {});
  const deactivate = vi.fn();
  let owner!: PluginContributions;
  const lifecycle = new PluginLifecycle({ runDependencies }, rootLogger, async (_, contributions) => {
    owner = contributions;
    owner.register({ kind: 'tool', id: 'tool', version: '1' }, () => ({
      deactivate,
      release,
      activate() {},
    }));
    return clean;
  });
  await lifecycle.replace(async () => [plugin]);
  const executing = gate();
  const active = owner.use(() => executing.promise);
  const done = lifecycle.trackRun('run-a' as RunId);
  try {
    runDependencies.mockRejectedValueOnce(new Error('storage unavailable'));
    expect(await lifecycle.deactivate(plugin.descriptor.id)).toMatchObject([{ status: 'draining' }]);
    expect(runDependencies).toHaveBeenLastCalledWith(['run-a']);
    expect(rootLogger.error).toHaveBeenCalledWith({ code: 'PLUGIN_DRAIN_CHECK_FAILED' }, expect.any(String));
    done();
    expect(await lifecycle.drain()).toMatchObject([{ status: 'draining' }]);
    expect(release).not.toHaveBeenCalled();
    executing.resolve();
    await active;
    await expect.poll(() => lifecycle.status()).toEqual([]);
    expect(release).toHaveBeenCalledOnce();
    expect(clean).toHaveBeenCalledOnce();
  } finally {
    executing.resolve();
    await active;
    await lifecycle.close();
  }
});

it('serializes admission behind a candidate and restores the prior generation on failure', async () => {
  const loading = gate();
  const setupStarted = gate();
  const log: string[] = [];
  const lifecycle = new PluginLifecycle(
    { runDependencies: async () => ({ configs: [], tools: [] }) },
    { info: vi.fn(), error: vi.fn() },
    async ({ descriptor: { version } }, contributions) => {
      contributions.register({ kind: 'model', ref: 'model@' + version }, () => ({
        deactivate: () => {
          log.push('deactivate:' + version);
        },
        activate: () => {
          log.push('activate:' + version);
        },
        release: () => {
          log.push('release:' + version);
        },
      }));
      if (version === '2') {
        setupStarted.resolve();
        await loading.promise;
        throw new Error('bad candidate');
      }
      return async () => {};
    },
  );
  await lifecycle.replace(async () => [plugin]);
  const upgrade = lifecycle.replace(async () => [
    { ...plugin, descriptor: { ...plugin.descriptor, version: '2' } },
  ]);
  const failure = expect(upgrade).rejects.toThrow('bad candidate');
  await setupStarted.promise;
  const admit = vi.fn(async () => lifecycle.status());
  const admission = lifecycle.withAdmission(admit);
  expect(admit).not.toHaveBeenCalled();
  expect(lifecycle.status()).toMatchObject([{ version: '1', status: 'draining' }]);
  loading.resolve();
  await failure;
  expect(await admission).toMatchObject([{ version: '1', status: 'active' }]);
  expect(log.slice(-2)).toEqual(['release:2', 'activate:1']);
  await lifecycle.close();
});
