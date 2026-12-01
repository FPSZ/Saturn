import { afterEach, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { PassThrough } from 'node:stream';
import { pathToFileURL } from 'node:url';
import type { CommandId, HostCommand, RunId, SessionId, WorkspaceId } from '@saturn-universe/core';
import {
  resolveCredentialMap,
  saturnHomeDir,
  userConfigPath,
  userCredentialsPath,
  userEnvPath,
  userWebSearchEnvPath,
  workspaceConfigPath,
  workspaceEnvPath,
} from '@saturn-universe/protocol';
import { openSqliteStore } from '@saturn-universe/storage';
import { loadHostConfiguration, parseHostArguments } from '../apps/runtime-host/src/host-configuration.js';
import { formatProviderCatalog, parseProviderCatalog } from '../apps/runtime-host/src/provider-catalog.js';
import { composeRuntime } from '../apps/runtime-host/src/composition.js';
import { createHostLogger } from '../apps/runtime-host/src/logger.js';
import { runProviderCommand } from '../apps/cli/src/provider.js';
import { modelFixture } from './fixtures/responses-fixtures.js';

afterEach(() => vi.unstubAllEnvs());

function makeCatalog(baseURL: string) {
  return parseProviderCatalog({
    version: 1,
    default_profile: 'primary',
    workspace_tools: true,
    run_defaults: { planner: 'auto' },
    profiles: {
      primary: {
        provider_id: 'primary',
        revision: '1',
        codec_version: 1,
        base_url: baseURL,
        model_id: 'fixed',
        credential_ref: 'env:SATURN_V01_PRIMARY_KEY',
      },
      secondary: {
        provider_id: 'secondary',
        revision: '1',
        codec_version: 1,
        base_url: baseURL,
        model_id: 'fixed',
        credential_ref: 'env:SATURN_V01_SECONDARY_KEY',
      },
    },
    team_presets: {
      review: {
        concurrency: 2,
        members: [{ id: 'reviewer', parent: 'main', task: 'Review {{prompt}}' }],
      },
    },
  });
}

it('resolves SATURN_HOME paths and defaults parseHostArguments root to cwd', () => {
  const customHome = path.resolve('.tmp/custom-saturn-home');
  expect(saturnHomeDir({ SATURN_HOME: ` ${customHome} ` })).toBe(customHome);
  expect(userConfigPath({ SATURN_HOME: customHome })).toBe(path.join(customHome, 'config.toml'));
  expect(userCredentialsPath({ SATURN_HOME: customHome })).toBe(path.join(customHome, 'credentials.toml'));
  expect(userEnvPath({ SATURN_HOME: customHome })).toBe(path.join(customHome, '.env'));
  expect(workspaceConfigPath('project')).toBe(path.join('project', '.saturn', 'config.toml'));
  expect(workspaceEnvPath('project')).toBe(path.join('project', '.env'));
  expect(parseHostArguments([])).toEqual({ root: process.cwd() });
});

it('discovers config in explicit > workspace > user order with trustedMcp flags', async () => {
  const home = await mkdtemp(path.resolve('.tmp/v01-home-'));
  const root = await mkdtemp(path.resolve('.tmp/v01-ws-'));
  vi.stubEnv('SATURN_HOME', home);

  expect((await loadHostConfiguration(root)).configSource).toBe('none');

  await writeFile(userConfigPath(), formatProviderCatalog(makeCatalog('http://127.0.0.1:50001/v1')));
  const userLoaded = await loadHostConfiguration(root);
  expect(userLoaded.configSource).toBe('user');
  expect(userLoaded.trustedMcp).toBe(true);
  expect(userLoaded.configPath).toBe(userConfigPath());
  expect(userLoaded.catalog?.runDefaults?.planner).toBe('auto');
  expect(userLoaded.catalog?.teamPresets?.review?.members[0]?.task).toBe('Review {{prompt}}');

  await mkdir(path.join(root, '.saturn'), { recursive: true });
  await writeFile(
    path.join(root, '.saturn/config.toml'),
    formatProviderCatalog(makeCatalog('http://127.0.0.1:50002/v1')),
  );
  const wsLoaded = await loadHostConfiguration(root);
  expect(wsLoaded.configSource).toBe('workspace');
  expect(wsLoaded.trustedMcp).toBe(false);
  expect(wsLoaded.catalog?.profiles[0]?.baseURL).toBe('http://127.0.0.1:50002/v1');

  const explicit = path.join(root, 'explicit.toml');
  await writeFile(explicit, formatProviderCatalog(makeCatalog('http://127.0.0.1:50003/v1')));
  const explicitLoaded = await loadHostConfiguration(root, explicit);
  expect(explicitLoaded.configSource).toBe('explicit');
  expect(explicitLoaded.trustedMcp).toBe(true);
  expect(explicitLoaded.catalog?.profiles[0]?.baseURL).toBe('http://127.0.0.1:50003/v1');
});

it('applies credential precedence ~/.saturn/.env < credentials.toml < <root>/.env < process.env without mutating process.env', async () => {
  const home = await mkdtemp(path.resolve('.tmp/v01-cred-home-'));
  const root = await mkdtemp(path.resolve('.tmp/v01-cred-ws-'));
  vi.stubEnv('SATURN_HOME', home);
  vi.stubEnv('V01_LAYER_KEY', undefined);
  vi.stubEnv('V01_ENV_KEY', 'from-process-env');

  await writeFile(
    userEnvPath(),
    ['# comment', '', 'V01_LAYER_KEY="from-user-env"', "V01_ONLY_USER_ENV='user-env-secret'"].join('\n'),
  );
  await writeFile(
    userCredentialsPath(),
    'version = 1\n\n[credentials]\nV01_LAYER_KEY = "from-credentials-toml"\nV01_CRED_TOML = "toml-secret"\n',
  );
  await writeFile(userWebSearchEnvPath(), 'export SATURN_TAVILY_API_KEY="tavily-web-search-secret"\n');
  await writeFile(path.join(root, '.env'), 'V01_LAYER_KEY=from-workspace-env\nV01_ENV_KEY=from-ws-ignored\n');

  const resolved = await resolveCredentialMap(root);
  expect(resolved.values.get('V01_ONLY_USER_ENV')).toBe('user-env-secret');
  expect(resolved.values.get('V01_CRED_TOML')).toBe('toml-secret');
  expect(resolved.values.get('SATURN_TAVILY_API_KEY')).toBe('tavily-web-search-secret');
  expect(resolved.values.get('V01_LAYER_KEY')).toBe('from-workspace-env');
  expect(resolved.values.get('V01_ENV_KEY')).toBe('from-process-env');
  expect(process.env.V01_ONLY_USER_ENV).toBeUndefined();
  expect(process.env.V01_CRED_TOML).toBeUndefined();
  expect(resolved.secrets).toEqual(
    expect.arrayContaining([
      'user-env-secret',
      'toml-secret',
      'tavily-web-search-secret',
      'from-workspace-env',
      'from-user-env',
    ]),
  );

  // Redacts loaded secrets in logger output
  const chunks: string[] = [];
  const stream = new PassThrough();
  stream.on('data', (chunk) => chunks.push(String(chunk)));
  const logger = createHostLogger(resolved.secrets, stream);
  logger.info(
    { detail: 'leaked toml-secret, user-env-secret, and tavily-web-search-secret' },
    'msg from-workspace-env',
  );
  const logged = chunks.join('');
  expect(logged).not.toContain('toml-secret');
  expect(logged).not.toContain('user-env-secret');
  expect(logged).not.toContain('tavily-web-search-secret');
  expect(logged).not.toContain('from-workspace-env');
  expect(logged).toContain('[REDACTED]');

  // Blank process.env stub and explicit env override file layers
  vi.stubEnv('V01_LAYER_KEY', '   ');
  vi.stubEnv('SATURN_TAVILY_API_KEY', 'env-tavily-override');
  const overridden = await resolveCredentialMap(root);
  expect(overridden.values.get('V01_LAYER_KEY')).toBe('   ');
  expect(overridden.values.get('SATURN_TAVILY_API_KEY')).toBe('env-tavily-override');
});

it('rejects malformed credentials.toml or .env with INVALID_CONFIG without echoing secrets', async () => {
  const home = await mkdtemp(path.resolve('.tmp/v01-bad-cred-'));
  const root = await mkdtemp(path.resolve('.tmp/v01-bad-ws-'));
  vi.stubEnv('SATURN_HOME', home);

  await writeFile(
    userCredentialsPath(),
    'version = 2\n[credentials]\nSECRET_KEY = "DO_NOT_ECHO_CRED_SECRET"\n',
  );
  await expect(resolveCredentialMap(root)).rejects.toMatchObject({ code: 'INVALID_CONFIG' });
  try {
    await resolveCredentialMap(root);
  } catch (error) {
    expect(String(error)).not.toContain('DO_NOT_ECHO_CRED_SECRET');
  }

  await writeFile(userCredentialsPath(), 'version = 1\n[credentials]\n');
  await writeFile(userEnvPath(), 'BAD_LINE_NO_EQUALS_DO_NOT_ECHO_ENV_SECRET\n');
  await expect(resolveCredentialMap(root)).rejects.toMatchObject({ code: 'INVALID_CONFIG' });
  try {
    await resolveCredentialMap(root);
  } catch (error) {
    expect(String(error)).not.toContain('DO_NOT_ECHO_ENV_SECRET');
  }
});

it('supports zero-config Host startup and on-demand partial profile credential validation', async () => {
  const home = await mkdtemp(path.resolve('.tmp/v01-host-home-'));
  const root = await mkdtemp(path.resolve('.tmp/v01-host-ws-'));
  vi.stubEnv('SATURN_HOME', home);
  vi.stubEnv('SATURN_V01_PRIMARY_KEY', undefined);
  vi.stubEnv('SATURN_V01_SECONDARY_KEY', undefined);

  // Zero-config startup
  const emptyStore = await openSqliteStore({
    filename: path.join(root, 'empty.sqlite'),
    instanceId: randomUUID(),
  });
  const emptyHost = await composeRuntime(emptyStore, root);
  try {
    expect(emptyHost.status).toMatchObject({
      configuredProfiles: 0,
      configSource: 'none',
      workspaceTools: false,
      modes: [],
      skills: [],
      teamPresets: [],
    });
    const ws = (await emptyHost.handle({
      protocolVersion: 1,
      requestId: randomUUID(),
      commandId: randomUUID() as CommandId,
      command: { type: 'workspace.create', rootUri: pathToFileURL(root).href },
    })) as { workspaceId: WorkspaceId };
    const sess = (await emptyHost.handle({
      protocolVersion: 1,
      requestId: randomUUID(),
      commandId: randomUUID() as CommandId,
      command: { type: 'session.create', workspaceId: ws.workspaceId, title: 'zero' },
    })) as { sessionId: SessionId };
    await expect(
      emptyHost.handle({
        protocolVersion: 1,
        requestId: randomUUID(),
        commandId: randomUUID() as CommandId,
        command: {
          type: 'run.submit',
          input: {
            workspaceId: ws.workspaceId,
            sessionId: sess.sessionId,
            content: [{ type: 'text', text: 'hi' }],
          },
        },
      }),
    ).rejects.toMatchObject({ code: 'INVALID_CONFIG' });
  } finally {
    await emptyHost.close();
    await emptyStore.close();
  }

  // Partial profile credentials from ~/.saturn/config.toml + ~/.saturn/credentials.toml
  const fixture = await modelFixture();
  await writeFile(userConfigPath(), formatProviderCatalog(makeCatalog(fixture.baseURL)));
  await writeFile(
    userCredentialsPath(),
    'version = 1\n\n[credentials]\nSATURN_V01_PRIMARY_KEY = "v01-secret-primary"\n',
  );
  const store = await openSqliteStore({
    filename: path.join(root, 'runtime.sqlite'),
    instanceId: randomUUID(),
  });
  const host = await composeRuntime(store, root);
  const send = (command: HostCommand) =>
    host.handle({
      protocolVersion: 1,
      requestId: randomUUID(),
      commandId: randomUUID() as CommandId,
      command,
    });
  try {
    expect(host.status).toMatchObject({
      configuredProfiles: 2,
      configSource: 'user',
      workspaceTools: true,
      teamPresets: ['review'],
      profiles: [
        expect.objectContaining({ name: 'primary', ready: true }),
        expect.objectContaining({ name: 'secondary', ready: false }),
      ],
    });
    const statusJson = JSON.stringify(host.status);
    expect(statusJson).not.toContain('credentialRef');
    expect(statusJson).not.toContain('v01-secret-primary');

    const ws = (await send({ type: 'workspace.create', rootUri: pathToFileURL(root).href })) as {
      workspaceId: WorkspaceId;
    };
    const sess = (await send({
      type: 'session.create',
      workspaceId: ws.workspaceId,
      title: 'partial-creds',
    })) as { sessionId: SessionId };

    await expect(
      send({
        type: 'run.submit',
        input: {
          workspaceId: ws.workspaceId,
          sessionId: sess.sessionId,
          profile: 'secondary',
          content: [{ type: 'text', text: 'hello' }],
        },
      }),
    ).rejects.toMatchObject({ code: 'CREDENTIAL_UNAVAILABLE' });

    const { runId } = (await send({
      type: 'run.submit',
      input: {
        workspaceId: ws.workspaceId,
        sessionId: sess.sessionId,
        profile: 'primary',
        content: [{ type: 'text', text: 'hello' }],
      },
    })) as { runId: RunId };
    await expect
      .poll(async () => (await store.stateReader.run(runId)).status, { timeout: 10000 })
      .toBe('completed');
  } finally {
    await host.close();
    await store.close();
    await fixture.close();
  }
}, 20000);

it('loads provider credentials and runs both Responses and Chat Completions from the host catalog', async () => {
  const home = await mkdtemp(path.resolve('.tmp/v01-auth-home-'));
  const root = await mkdtemp(path.resolve('.tmp/v01-auth-ws-'));
  vi.stubEnv('SATURN_HOME', home);
  vi.stubEnv('SATURN_PROVIDER_FIXTURE_API_KEY', undefined);
  const fixture = await modelFixture((body) =>
    Array.isArray(body.messages)
      ? {
          response: {
            id: 'chat-fixture',
            choices: [
              { index: 0, message: { role: 'assistant', content: 'Chat completed.' }, finish_reason: 'stop' },
            ],
            usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 },
          },
        }
      : {},
  );
  const store = await openSqliteStore({
    filename: path.join(root, 'runtime.sqlite'),
    instanceId: randomUUID(),
  });
  const auth = { root, writeLine: () => undefined };
  let host: Awaited<ReturnType<typeof composeRuntime>> | undefined;
  try {
    await runProviderCommand(
      [
        'add',
        'fixture',
        '--base-url',
        fixture.baseURL,
        '--api-key',
        'auth-fixture-secret',
        '--models',
        'fixed',
        '--no-probe',
      ],
      auth,
    );
    await runProviderCommand(
      [
        'add',
        'deepseek',
        '--base-url',
        fixture.baseURL,
        '--api-key',
        'auth-deepseek-secret',
        '--protocol',
        'openai-chat',
        '--models',
        'deepseek-chat',
        '--no-probe',
      ],
      auth,
    );
    host = await composeRuntime(store, root);
    expect(host.status).toMatchObject({
      defaultProfile: 'fixture/fixed',
      profiles: [
        { name: 'fixture/fixed', ready: true },
        { name: 'deepseek/deepseek-chat', protocol: 'openai-chat', ready: true },
      ],
    });
    expect(JSON.stringify(host.status)).not.toContain('auth-fixture-secret');
    const send = (command: HostCommand) =>
      host!.handle({
        protocolVersion: 1,
        requestId: randomUUID(),
        commandId: randomUUID() as CommandId,
        command,
      });
    const { workspaceId } = (await send({ type: 'workspace.create', rootUri: pathToFileURL(root).href })) as {
      workspaceId: WorkspaceId;
    };
    const { sessionId } = (await send({ type: 'session.create', workspaceId, title: 'provider' })) as {
      sessionId: SessionId;
    };
    const input = { workspaceId, sessionId, content: [{ type: 'text' as const, text: 'hello' }] };
    const { runId } = (await send({ type: 'run.submit', input })) as { runId: RunId };
    await expect
      .poll(async () => (await store.stateReader.run(runId)).status, { timeout: 10000 })
      .toBe('completed');
    const { runId: chatRunId } = (await send({
      type: 'run.submit',
      input: { ...input, profile: 'deepseek/deepseek-chat' },
    })) as { runId: RunId };
    await expect
      .poll(async () => (await store.stateReader.run(chatRunId)).status, { timeout: 10000 })
      .toBe('completed');
    expect(fixture.requests.map(({ url }) => url)).toEqual([
      '/custom/v1/responses',
      '/custom/v1/chat/completions',
    ]);
    expect(fixture.requests.at(-1)?.headers.authorization).toBe('Bearer auth-deepseek-secret');
  } finally {
    await host?.close();
    await store.close();
    await fixture.close();
  }
}, 20000);
