import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Context } from '@deepseek-ai/cordis';
import { canonicalJson } from '@saturn-universe/core';
import type {
  CommandId,
  ContextProvider,
  HostCommand,
  ProviderProfile,
  RunId,
  SessionId,
  ToolDefinition,
  ToolHandler,
  WorkspaceId,
} from '@saturn-universe/core';
import {
  defineCordisPlugin,
  defineSaturnPlugin,
  SUPPORTED_CORDIS_VERSION,
} from '@saturn-universe/plugin-sdk';
import type { SaturnPluginRegistrarV1 } from '@saturn-universe/plugin-sdk';
import { openSqliteStore } from '@saturn-universe/storage';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { composeRuntime } from '../composition.js';
import { defaultCapabilities } from '../configuration.js';
import * as envProbe from '../env-probe.js';
import { formatProviderCatalog, parseProviderCatalog } from '../provider-catalog.js';
import { createPluginContext, startHostContext } from './host-context.js';
import type { RequiredHostPlugin } from './required-host-plugin.js';
import { adaptCordisPlugin, adaptSaturnPlugin } from './plugin-sdk-adapter.js';

const identity = { id: 'sdk-fixture', version: '2.0.0' };
const definition: ToolDefinition = {
  name: 'sdk_read',
  version: '1',
  description: 'Read a fixture value',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  source: { kind: 'plugin', sourceId: identity.id },
  effects: 'read',
  supportsIdempotencyKey: true,
  supportsReconcile: false,
  concurrency: 'parallel',
  timeoutMs: 1000,
};
const observation = {
  outcome: { status: 'success', content: [{ type: 'text', text: 'raw tool output' }] },
  effect: 'none',
} as const;
const provider: ContextProvider = {
  id: 'sdk-context',
  version: '1',
  phase: 'extensions',
  required: true,
  priority: 0,
  timeoutMs: 1000,
  async collect() {
    return {
      providerId: this.id,
      version: this.version,
      prompt: [
        {
          id: 'sdk-prompt',
          source: this.id,
          priority: 0,
          authority: 'configured_instruction',
          text: 'Prompt from the SDK fixture.',
          required: true,
        },
      ],
      background: [],
      tools: [],
      relevantTurnIds: [],
    };
  },
};
const profile: ProviderProfile = {
  id: 'sdk-profile',
  revision: '1',
  protocol: 'openai-responses',
  baseURL: 'http://sdk-fixture.invalid/v1',
  apiKeyRef: 'env:SATURN_SDK_TEST_KEY',
  credentialScopeRef: 'sdk-fixture',
  headers: {},
  codecId: 'saturn-responses',
  codecVersion: 1,
  models: {
    'sdk-model': {
      ...defaultCapabilities,
      tools: true,
      streaming: false,
      responses: { ...defaultCapabilities.responses, metadataParameter: true },
    },
  },
};
const profileRef = `${profile.id}@${profile.revision}`;
const model = { providerId: profile.id, modelId: 'sdk-model', profileRef };
const hookBinding = { id: 'plugin:sdk-fixture:presentation', version: identity.version };
const hash = (value: unknown) => createHash('sha256').update(canonicalJson(value)).digest('hex');

let root: string;
let store: Awaited<ReturnType<typeof openSqliteStore>>;
let close: (() => Promise<void>) | undefined;

beforeEach(async () => {
  root = await mkdtemp(path.resolve('.tmp/plugin-sdk-'));
  store = await openSqliteStore({ filename: path.join(root, 'runtime.sqlite'), instanceId: randomUUID() });
  close = undefined;
  vi.stubEnv('SATURN_HOME', path.join(root, 'home'));
  vi.stubEnv('SATURN_PROVIDER_PROFILE', undefined);
  vi.stubEnv('SATURN_SDK_TEST_KEY', 'sdk-test-only-key');
  vi.spyOn(envProbe, 'probeHostEnvironment').mockResolvedValue({
    platform: process.platform,
    arch: process.arch,
    pathSep: path.sep,
    workspaceRoot: root,
    availableReadonlyCommands: [],
    missingReadonlyCommands: [],
    availableRuntimes: [],
  });
  vi.spyOn(envProbe, 'collectWorkspaceSnapshot').mockResolvedValue({
    workspaceEntries: [],
    isGitRepo: false,
  });
});

afterEach(async () => {
  try {
    await close?.();
  } finally {
    await store.close();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});

function start(requiredPlugins: readonly RequiredHostPlugin[] = [], timeoutMs = 5000) {
  return startHostContext(store, root, {
    requiredPlugins,
    timeoutMs,
    tools: { config: {}, hash, trustedConfig: false },
    model: {
      catalog: undefined,
      entryProfile: undefined,
      profile: undefined,
      taskProfile: undefined,
      credential: () => undefined,
      hash,
    },
    logger: { info: vi.fn(), error: vi.fn() },
  });
}

it.each([
  [true, false],
  [false, false],
  [true, true],
])(
  'runs the registrar contributions with plugin tool grant %s and scoped override %s',
  async (granted, scoped) => {
    const invoke = vi.fn(async () => observation);
    const globalInvoke = vi.fn(async () => observation);
    const requests: Record<string, unknown>[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, options: RequestInit) => {
        const first = requests.length === 0;
        requests.push(JSON.parse(String(options.body)));
        return Response.json({
          id: first ? 'resp_call' : 'resp_done',
          object: 'response',
          model: 'sdk-model',
          created_at: 1,
          status: 'completed',
          output: first
            ? [
                {
                  type: 'function_call',
                  id: 'fc_sdk',
                  call_id: 'call_sdk',
                  name: definition.name,
                  arguments: '{}',
                  status: 'completed',
                },
              ]
            : [
                {
                  type: 'message',
                  id: 'msg_sdk',
                  role: 'assistant',
                  phase: 'final_answer',
                  status: 'completed',
                  content: [{ type: 'output_text', text: 'Done.', annotations: [] }],
                },
              ],
          usage: {
            input_tokens: 20,
            output_tokens: 10,
            total_tokens: 30,
            input_tokens_details: { cached_tokens: 0 },
            output_tokens_details: { reasoning_tokens: 0 },
          },
        });
      }),
    );
    const configFile = path.join(root, 'config.toml');
    await writeFile(
      configFile,
      formatProviderCatalog(
        parseProviderCatalog({
          version: 1,
          default_profile: 'default',
          profiles: {
            default: {
              provider_id: 'fixture',
              revision: '1',
              codec_version: 1,
              base_url: profile.baseURL,
              model_id: model.modelId,
              credential_ref: profile.apiKeyRef,
              capabilities: profile.models[model.modelId],
            },
          },
          ...(granted && {
            modes: {
              'default@1': {
                plugins: {
                  [identity.id]: {
                    enabled: false,
                    allowed_tools: [definition.name],
                    read_only_tools: [definition.name],
                  },
                },
              },
            },
          }),
        }),
      ),
    );
    const plugin = defineSaturnPlugin({
      ...identity,
      async setup(api, config: { prompt: string }) {
        expect(api).toMatchObject({
          pluginId: identity.id,
          pluginVersion: identity.version,
          workspaceRoot: root,
        });
        expect(Object.keys(api).sort()).toEqual([
          'logger',
          'onDispose',
          'pluginId',
          'pluginVersion',
          'registerContextProvider',
          'registerHook',
          'registerModelProfile',
          'registerTool',
          'workspaceRoot',
        ]);
        expect(Object.isFrozen(api)).toBe(true);
        expect(Object.keys(api.logger).sort()).toEqual(['error', 'info']);
        if (scoped) {
          api.registerTool(definition, { invoke: globalInvoke });
          api.registerTool(definition, { invoke }, { scope: { kind: 'role', roles: ['main'] } });
        } else api.registerTool(definition, { invoke });
        await Promise.resolve();
        api.registerModelProfile(profile);
        api.registerContextProvider(provider);
        api.registerHook({
          id: 'presentation',
          beforeModelRequest: () => ({ metadata: { sdk: config.prompt } }),
          evaluateToolPermission: () => ({ decision: 'allow' }),
          formatToolResult: (_result, text) => text.replace('raw tool output', 'formatted SDK output'),
        });
      },
    });
    const runtime = await composeRuntime(store, root, {
      configFile,
      hostPlugins: [adaptSaturnPlugin(plugin, { prompt: 'registered' })],
    });
    close = () => runtime.close();
    const send = (command: HostCommand) =>
      runtime.handle({
        protocolVersion: 1,
        requestId: randomUUID(),
        commandId: randomUUID() as CommandId,
        command,
      });
    const { workspaceId } = (await send({ type: 'workspace.create', rootUri: pathToFileURL(root).href })) as {
      workspaceId: WorkspaceId;
    };
    const { sessionId } = (await send({ type: 'session.create', workspaceId, title: 'SDK' })) as {
      sessionId: SessionId;
    };
    const { runId } = (await send({
      type: 'run.submit',
      input: {
        workspaceId,
        sessionId,
        model,
        permissionMode: 'full',
        content: [{ type: 'text', text: 'Run.' }],
      },
    })) as { runId: RunId };
    await expect
      .poll(async () => (await store.stateReader.run(runId)).status, { timeout: 8000 })
      .toBe('completed');
    const { config } = await store.environmentReader.load(runId);
    expect(config.pluginBindings).toMatchObject({
      tools: expect.arrayContaining([
        expect.objectContaining({
          name: definition.name,
          version: definition.version,
          source: definition.source,
          ...(scoped ? { scopeKey: 'role:main' } : {}),
        }),
      ]),
      modelProvider: { profileRef, providerId: model.providerId, revision: profile.revision },
      contextProviders: expect.arrayContaining([{ id: provider.id, version: provider.version }]),
      hooks: [hookBinding],
    });
    expect(requests).toHaveLength(2);
    expect(requests[0]).toMatchObject({
      model: model.modelId,
      metadata: { sdk: 'registered' },
      tools: expect.arrayContaining([expect.objectContaining({ name: definition.name })]),
    });
    expect(requests[0]!.instructions).toContain('Prompt from the SDK fixture.');
    const input = requests[1]!.input as { type: string; output?: string }[];
    const toolOutput = input.find(({ type }) => type === 'function_call_output')!.output;
    if (granted) {
      expect(invoke).toHaveBeenCalledOnce();
      expect(globalInvoke).not.toHaveBeenCalled();
      expect(toolOutput).toContain('formatted SDK output');
      expect(toolOutput).not.toContain('raw tool output');
    } else {
      expect(invoke).not.toHaveBeenCalled();
      expect(toolOutput).toContain('Tool permission denied');
    }
  },
  15000,
);

const handler: ToolHandler = {
  async invoke() {
    return observation;
  },
};

it('soft-deactivates all contributions and drains cleanup callbacks in reverse order', async () => {
  const host = await start();
  close = host.dispose;
  const { saturnTools, saturnModel, saturnContext, saturnHooks } = host.ctx;
  const callbacks: string[] = [];
  const disposeLog = vi.spyOn(host.ctx.saturnPluginHost.logger, 'error');
  const plugin = defineSaturnPlugin({
    ...identity,
    setup(api) {
      api.onDispose(() => {
        callbacks.push('first');
      });
      api.registerTool(definition, handler);
      api.registerModelProfile(profile);
      api.registerContextProvider(provider);
      api.registerHook({ id: 'presentation', formatToolResult: () => 'fixture' });
      api.onDispose(() => {
        callbacks.push('failed');
        throw new Error('cleanup error');
      });
      api.onDispose(async () => {
        await new Promise(setImmediate);
        callbacks.push('last');
      });
    },
  });
  const fiber = host.ctx.plugin(adaptSaturnPlugin(plugin, undefined));
  await fiber.await();
  expect(saturnTools.registry.isActive(definition.name, definition.version)).toBe(true);
  expect(saturnModel.providers.isActive(profileRef)).toBe(true);
  expect(saturnContext.listProviders()).toEqual(
    expect.arrayContaining([expect.objectContaining({ id: provider.id })]),
  );
  expect(saturnHooks.list()).toEqual([hookBinding]);

  await fiber.dispose();
  expect(callbacks).toEqual(['last', 'failed', 'first']);
  expect(disposeLog).toHaveBeenCalledOnce();
  expect(saturnTools.registry.isActive(definition.name, definition.version)).toBe(false);
  expect(saturnModel.providers.isActive(profileRef)).toBe(false);
  expect(saturnContext.listProviders().map(({ id }) => id)).not.toContain(provider.id);
  expect(saturnHooks.list()).toEqual([]);
  await expect(saturnTools.registry.resolve(definition.name, definition.version)).resolves.toMatchObject({
    definition,
  });
  expect(saturnModel.providers.resolve(model).profile).toEqual(profile);
  expect(saturnContext.resolveProvider(provider.id, provider.version)).toMatchObject({ id: provider.id });
  expect(saturnHooks.resolve(hookBinding).formatToolResult).toBeTypeOf('function');
  await host.dispose();
  expect(callbacks).toEqual(['last', 'failed', 'first']);
});

it.each(['exception', 'timeout'])('rolls back partial setup on %s and closes the registrar', async (mode) => {
  const failure = new Error('fixture setup failed');
  let resume!: () => void;
  const resumed = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const lateMutation = vi.fn<(error: unknown) => void>();
  const cleanupStates: boolean[] = [];
  let services!: Pick<Context, 'saturnTools' | 'saturnContext'>;
  const plugin = defineSaturnPlugin({
    ...identity,
    async setup(api) {
      api.registerTool(definition, handler);
      api.onDispose(() => {
        cleanupStates.push(services.saturnContext.listProviders().some(({ id }) => id === provider.id));
      });
      api.registerContextProvider(provider);
      api.onDispose(async () => {
        await new Promise(setImmediate);
        cleanupStates.push(services.saturnContext.listProviders().some(({ id }) => id === provider.id));
      });
      if (mode === 'exception') throw failure;
      await resumed;
      try {
        api.registerTool(definition, handler);
      } catch (error) {
        lateMutation(error);
      }
    },
  });
  const startup = start(
    [
      {
        name: 'capture-registries',
        inject: ['saturnTools', 'saturnContext'],
        apply({ saturnTools, saturnContext }) {
          services = { saturnTools, saturnContext };
        },
      },
      adaptSaturnPlugin(plugin, undefined),
    ],
    mode === 'timeout' ? 500 : 5000,
  );
  if (mode === 'exception') await expect(startup).rejects.toBe(failure);
  else await expect(startup).rejects.toThrow(/timed out.*saturn-plugin:sdk-fixture/);
  expect(cleanupStates).toEqual([true, false]);
  expect(services.saturnTools.registry.isActive(definition.name, definition.version)).toBe(false);
  await expect(
    services.saturnTools.registry.resolve(definition.name, definition.version),
  ).rejects.toMatchObject({
    code: 'TOOL_UNAVAILABLE',
  });
  expect(() => services.saturnContext.resolveProvider(provider.id, provider.version)).toThrow(
    expect.objectContaining({ code: 'PLUGIN_VERSION_UNAVAILABLE' }),
  );
  if (mode === 'timeout') {
    resume();
    await expect
      .poll(() => lateMutation.mock.calls[0]?.[0])
      .toMatchObject({ code: 'PLUGIN_REGISTRAR_CLOSED' });
  }
});

it.each([
  [
    'builtin tool',
    (api) => api.registerTool({ ...definition, source: { kind: 'builtin' } }, handler),
    'INVALID_PLUGIN_TOOL_SOURCE',
  ],
  [
    'MCP tool',
    (api) =>
      api.registerTool(
        { ...definition, source: { kind: 'mcp', serverId: 'mcp', remoteName: 'read' } },
        handler,
      ),
    'INVALID_PLUGIN_TOOL_SOURCE',
  ],
  [
    'another plugin tool',
    (api) => api.registerTool({ ...definition, source: { kind: 'plugin', sourceId: 'other' } }, handler),
    'INVALID_PLUGIN_TOOL_SOURCE',
  ],
  [
    'reserved provider',
    (api) => api.registerContextProvider({ ...provider, id: 'core' }),
    'RESERVED_CONTEXT_PROVIDER',
  ],
  [
    'foreign hook ID',
    (api) => api.registerHook({ id: 'plugin:other:hook', formatToolResult: () => '' }),
    'INVALID_PLUGIN_HOOK',
  ],
  [
    'tool with no scope roles',
    (api) => api.registerTool(definition, handler, { scope: { kind: 'role', roles: [] } }),
    'INVALID_CONTRIBUTION_SCOPE',
  ],
  [
    'provider with no scope roles',
    (api) => api.registerContextProvider(provider, { scope: { kind: 'role', roles: [] } }),
    'INVALID_CONTRIBUTION_SCOPE',
  ],
  [
    'hook with no scope roles',
    (api) =>
      api.registerHook({ id: 'fixture', formatToolResult: () => '' }, { scope: { kind: 'role', roles: [] } }),
    'INVALID_CONTRIBUTION_SCOPE',
  ],
  [
    'unsupported profile',
    (api) => api.registerModelProfile({ ...profile, baseURL: 'http://fixture.invalid/v1/responses' }),
    'profile_mismatch',
  ],
] satisfies [string, (api: SaturnPluginRegistrarV1) => unknown, string][])(
  'rejects registration of a %s',
  async (_name, register, code) => {
    const plugin = defineSaturnPlugin({
      ...identity,
      setup(api) {
        register(api);
      },
    });
    await expect(start([adaptSaturnPlugin(plugin, undefined)])).rejects.toMatchObject(
      code === 'profile_mismatch' ? { error: { code } } : { code },
    );
  },
);

it('mounts a direct Cordis plugin only with the same Context constructor', async () => {
  const host = createPluginContext();
  close = host.dispose;
  const cleanup = vi.fn();
  const apply = vi.fn<(config: { enabled: boolean }) => void>();
  const descriptor = defineCordisPlugin({
    ...identity,
    cordisVersion: SUPPORTED_CORDIS_VERSION,
    cordisContextClass: Context,
    plugin: {
      apply(ctx: Context, config: { enabled: boolean }) {
        apply(config);
        ctx.effect(() => cleanup);
      },
    },
  });
  for (const cordisContextClass of [class OtherContext extends Context {}, class OtherContext {}]) {
    expect(() =>
      adaptCordisPlugin({ ...descriptor, cordisContextClass }, { enabled: true }, host.root),
    ).toThrow(expect.objectContaining({ name: 'RuntimeError', code: 'PLUGIN_CORDIS_INSTANCE_MISMATCH' }));
  }
  expect(apply).not.toHaveBeenCalled();
  const fiber = adaptCordisPlugin(descriptor, { enabled: true }, host.root);
  await fiber.await();
  expect(apply).toHaveBeenCalledExactlyOnceWith({ enabled: true });
  await host.dispose();
  expect(cleanup).toHaveBeenCalledOnce();
});
