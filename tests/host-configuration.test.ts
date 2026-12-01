import { afterEach, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, symlink, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { openSqliteStore } from '@saturn-universe/storage';
import { discoverAgentSkills } from '@saturn-universe/protocol';
import { composeRuntime } from '../apps/runtime-host/src/composition.js';
import { loadHostConfiguration, parseHostArguments } from '../apps/runtime-host/src/host-configuration.js';
import { resolveActiveMode, resolveModeToolLayers } from '../apps/runtime-host/src/modes.js';
import { loadModePlugins } from '../apps/runtime-host/src/cordis/plugin-loader.js';
import {
  formatProviderCatalog,
  parseProviderCatalog,
  parseProviderToml,
  profileModel,
  resolveRunDefaults,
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
  { globalTimeout: 7_200_000, modeSettings: '', expected: 7_200_000 },
  {
    globalTimeout: 150_000,
    modeSettings: '\n[modes."default@1".limits]\ntool_timeout_ms = 7_200_000',
    expected: 7_200_000,
  },
  {
    globalTimeout: 7_200_000,
    modeSettings: '\n[modes."default@1".limits]\ntool_timeout_ms = 120_000',
    expected: 120_000,
  },
])(
  'resolves the selected mode tool timeout to $expected ms with global timeout $globalTimeout ms',
  async ({ globalTimeout, modeSettings, expected }) => {
    const root = await mkdtemp(path.resolve('.tmp/tool-timeout-config-'));
    const filename = path.join(root, 'config.toml');
    await writeFile(
      filename,
      `${formatProviderCatalog(catalog)}\n[run_defaults]\ntool_timeout_ms = ${globalTimeout}\n${modeSettings}\n`,
    );
    const { catalog: loaded } = await loadHostConfiguration(root, filename, {
      SATURN_HOME: path.join(root, 'home'),
    });
    const { activeMode, modeBudget } = resolveActiveMode(loaded);
    const limits = resolveRunDefaults(profileModel(loaded!.profiles[0]!), loaded?.runDefaults, {
      modeBudget,
    }).limits;
    expect(activeMode.limits?.toolTimeoutMs).toBe(modeSettings ? expected : undefined);
    expect(limits.toolTimeoutMs).toBe(expected);
    expect(limits.shellTimeoutMs).toBeUndefined();
  },
);

it('discovers sorted Mode packages and loads their local or legacy plugin entries', async () => {
  const root = await mkdtemp(path.resolve('.tmp/discovered-mode-'));
  const home = path.join(root, 'home');
  const env = { SATURN_HOME: home };
  const write = async (relative: string, text: string) => {
    const filename = path.join(home, relative);
    await mkdir(path.dirname(filename), { recursive: true });
    await writeFile(filename, text);
  };
  const plugin = (version: string) => `export default {
    id: 'example', version: '${version}', kind: 'saturn-registrar', apiVersion: 1, setup() {}
  };`;
  await write('package.json', '{}');
  await write(
    'modes/z-legacy/mode.toml',
    `[modes."legacy@1".plugins.example]\nentry = "./modes/z-legacy/plugin/index.mjs"`,
  );
  await write('modes/z-legacy/plugin/index.mjs', plugin('2.0.0'));
  await write('modes/z-legacy/modes/z-legacy/plugin/index.mjs', plugin('3.0.0'));
  await write('modes/a-local/mode.toml', `[modes."local@1".plugins.example]\nentry = "./plugin/index.mjs"`);
  await write('modes/a-local/plugin/index.mjs', plugin('1.0.0'));
  await write(
    'modes/a-local/skills/example/SKILL.md',
    '---\nname: example\ndescription: Example skill\n---\nInstructions.',
  );
  await mkdir(path.join(home, 'modes', 'no-manifest'));
  await mkdir(path.join(root, 'outside'));
  await writeFile(path.join(root, 'outside', 'mode.toml'), '[modes."outside@1"]');
  await symlink(path.join(root, 'outside'), path.join(home, 'modes', 'linked'), 'junction');

  const configuration = await loadHostConfiguration(root, undefined, env);
  expect(configuration.configSource).toBe('none');
  expect(Object.keys(configuration.catalog?.modes ?? {})).toEqual(['local@1', 'legacy@1']);
  const load = (name: string) =>
    loadModePlugins(resolveActiveMode(configuration.catalog, name).activeMode, configuration, {
      info: vi.fn(),
      error: vi.fn(),
    });
  await expect(load('local')).resolves.toMatchObject([{ descriptor: { version: '1.0.0' } }]);
  await expect(load('legacy')).resolves.toMatchObject([{ descriptor: { version: '3.0.0' } }]);
  await unlink(path.join(home, 'modes/z-legacy/modes/z-legacy/plugin/index.mjs'));
  await expect(load('legacy')).resolves.toMatchObject([{ descriptor: { version: '2.0.0' } }]);

  await expect(discoverAgentSkills(root, { env })).resolves.toContainEqual(
    expect.objectContaining({ name: 'example', scope: 'user', source: 'user:.saturn/modes/a-local/skills' }),
  );

  await writeFile(path.join(root, 'outside/index.mjs'), plugin('4.0.0'));
  await symlink(path.join(root, 'outside'), path.join(home, 'modes/a-local/linked-plugin'), 'junction');
  await write(
    'modes/a-local/mode.toml',
    `[modes."local@1".plugins.example]\nentry = "./linked-plugin/index.mjs"`,
  );
  const escaped = await loadHostConfiguration(root, undefined, env);
  await expect(
    loadModePlugins(resolveActiveMode(escaped.catalog, 'local').activeMode, escaped, {
      info: vi.fn(),
      error: vi.fn(),
    }),
  ).rejects.toMatchObject({ code: 'PLUGIN_ENTRY_INVALID' });
});

it('merges user overrides into discovered fields and retains the original plugin entry source', async () => {
  const root = await mkdtemp(path.resolve('.tmp/discovered-mode-overrides-'));
  const home = path.join(root, 'home');
  const modeDir = path.join(home, 'modes', 'custom');
  await mkdir(modeDir, { recursive: true });
  await writeFile(path.join(home, 'package.json'), '{}');
  await writeFile(
    path.join(modeDir, 'mode.toml'),
    `
[modes."default@1"]
display_name = "Bundled default"
instructions = "Use the package workflow."
[modes."default@1".tools]
workspace_tools = false
builtin_agent_tools = false
[modes."default@1".plugins.example]
entry = "./plugin.mjs"
[modes."default@1".plugins.example.config]
keep = 1
level = 1
`,
  );
  await writeFile(
    path.join(modeDir, 'plugin.mjs'),
    `export default {
    id: 'example', version: '1.0.0', kind: 'saturn-registrar', apiVersion: 1, setup() {}
  };`,
  );
  await writeFile(
    path.join(home, 'config.toml'),
    `version = 1
[modes."default@1".tools]
workspace_tools = true
[modes."default@1".plugins.example.config]
level = 2
`,
  );
  const logger = { info: vi.fn(), error: vi.fn() };
  const load = async () => {
    const configuration = await loadHostConfiguration(root, undefined, { SATURN_HOME: home });
    const { activeMode } = resolveActiveMode(configuration.catalog);
    expect(activeMode).toMatchObject({
      ref: 'default@1',
      builtin: true,
      displayName: 'Bundled default',
      prompts: { instructions: 'Use the package workflow.' },
      tools: { workspaceTools: true, builtinAgentTools: false },
    });
    return loadModePlugins(activeMode, configuration, logger);
  };
  await expect(load()).resolves.toMatchObject([
    { descriptor: { id: 'example' }, config: { keep: 1, level: 2 } },
  ]);

  await mkdir(path.join(root, '.saturn'));
  await writeFile(path.join(root, '.saturn/config.toml'), 'version = 1\n[providers]\n');
  await expect(load()).resolves.toMatchObject([
    { descriptor: { id: 'example' }, config: { keep: 1, level: 2 } },
  ]);
  await writeFile(
    path.join(root, '.saturn/config.toml'),
    `version = 1
[modes."default@1".plugins.example.config]
level = 3
`,
  );
  await expect(load()).rejects.toMatchObject({ code: 'PLUGIN_TRUST_REQUIRED' });
});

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
