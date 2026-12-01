import { afterEach, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { openSqliteStore } from '@saturn-universe/storage';
import { composeRuntime } from '../apps/runtime-host/src/composition.js';
import { loadHostConfiguration, parseHostArguments } from '../apps/runtime-host/src/host-configuration.js';
import { resolveActiveMode, resolveModeToolLayers } from '../apps/runtime-host/src/modes.js';
import {
  formatProviderCatalog,
  parseProviderCatalog,
  parseProviderToml,
  profileModel,
  selectProfile,
} from '../apps/runtime-host/src/provider-catalog.js';

const catalog = parseProviderCatalog({
  version: 1,
  default_profile: 'default',
  profiles: Object.fromEntries(
    ['default', 'host', 'task'].map((name) => [
      name,
      {
        provider_id: name,
        revision: '1',
        codec_version: 1,
        base_url: 'http://127.0.0.1:50000/v1',
        model_id: 'fixture',
        credential_ref: 'env:AUDIT_HOST_SYNTHETIC_KEY',
      },
    ]),
  ),
  task_profiles: { review: 'task' },
});

afterEach(() => vi.unstubAllEnvs());

it.each([
  ['', true],
  ['workspace_tools = false', false],
  ['workspace_tools = true\n[modes."default@1".tools]\nworkspace_tools = false', false],
  ['workspace_tools = false\n[modes."default@1".tools]\nworkspace_tools = true', true],
] as const)('resolves workspace tools for default@1 with configuration %j', (settings, enabled) => {
  const config = parseProviderToml(`version = 1\n${settings}\n[providers]\n`);
  const { activeMode } = resolveActiveMode(config);
  expect(resolveModeToolLayers(activeMode, config.workspaceTools)).toMatchObject({
    workspaceTools: enabled,
    processManager: enabled,
  });
});

it('validates task selection independently and places it before the Host default', () => {
  expect(selectProfile(catalog, { entryProfile: 'host', taskProfile: 'review' }).name).toBe('task');
  expect(() => selectProfile(catalog, { profile: 'default', taskProfile: 'review' })).toThrowError(
    expect.objectContaining({ code: 'INVALID_CONFIG' }),
  );
  expect(() => selectProfile(catalog, { entryProfile: 'missing', taskProfile: 'review' })).toThrowError(
    expect.objectContaining({ code: 'INVALID_CONFIG' }),
  );
  for (const selection of [
    {},
    { entryProfile: 'host' },
    { profile: 'host' },
    { model: profileModel(catalog.profiles[0]!) },
  ]) {
    for (const taskProfile of ['missing', 'toString', '__proto__']) {
      expect(() => selectProfile(catalog, { ...selection, taskProfile })).toThrowError(
        expect.objectContaining({ code: 'INVALID_CONFIG' }),
      );
    }
  }
});

it('ignores missing default configuration and refuses a missing explicit TOML file', async () => {
  const root = await mkdtemp(path.resolve('.tmp/audit-host-config-'));
  const missing = path.join(root, 'missing.toml');
  expect((await loadHostConfiguration(root)).catalog).toBeUndefined();
  await expect(loadHostConfiguration(root, missing)).rejects.toMatchObject({ code: 'INVALID_CONFIG' });
  await mkdir(path.join(root, '.saturn'));
  await writeFile(path.join(root, '.saturn/config.toml'), formatProviderCatalog(catalog));
  await expect(loadHostConfiguration(root, missing)).rejects.toMatchObject({ code: 'INVALID_CONFIG' });
});

it('rejects a valid retired Host JSON file even when passed explicitly', async () => {
  const root = await mkdtemp(path.resolve('.tmp/audit-host-config-'));
  const filename = path.join(root, 'runtime.json');
  await writeFile(filename, JSON.stringify({ version: 1, counter: { approval: 'ask' } }));
  await expect(loadHostConfiguration(root, filename)).rejects.toMatchObject({ code: 'INVALID_CONFIG' });
});

it('rejects a second positional argument even when it names a TOML file', () => {
  expect(() => parseHostArguments(['workspace', 'runtime.toml'])).toThrowError(
    expect.objectContaining({ code: 'INVALID_CONFIG' }),
  );
});

it.each([
  [
    'a retired Provider identity',
    'SATURN_PROVIDER_BASE_URL=https://example.test/v1\nSATURN_PROVIDER_MODEL=fixed\n',
  ],
  ['only a named credential', ''],
])('starts without a configured model when the workspace .env supplies %s', async (_, identity) => {
  const root = await mkdtemp(path.resolve('.tmp/provider-env-no-profile-'));
  vi.stubEnv('SATURN_HOME', path.join(root, 'home'));
  vi.stubEnv('SATURN_PROVIDER_PROFILE', undefined);
  await writeFile(path.join(root, '.env'), identity + 'SATURN_PROVIDER_API_KEY=fixture-env-key\n');
  const store = await openSqliteStore({
    filename: path.join(root, 'runtime.sqlite'),
    instanceId: randomUUID(),
  });
  let host: Awaited<ReturnType<typeof composeRuntime>> | undefined;
  try {
    host = await composeRuntime(store, root);
    expect(host.status).toMatchObject({ configuredProfiles: 0, configSource: 'none' });
    expect(host.status).not.toHaveProperty('modelId');
    expect(JSON.stringify(host.status)).not.toContain('fixture-env-key');
  } finally {
    await host?.close();
    await store.close();
  }
});
