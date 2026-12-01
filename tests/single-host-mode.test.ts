import { randomUUID } from 'node:crypto';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import type {
  AgentSessionId,
  CommandId,
  HostCommand,
  RunId,
  SessionId,
  WorkspaceId,
} from '@saturn-universe/core';
import { decodeCommand, validHostCommandResult } from '@saturn-universe/protocol';
import { openSqliteStore } from '@saturn-universe/storage';
import type { ContainerRunner } from '@saturn-universe/tools';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { request } from '../apps/cli/src/client.js';
import { exportSessionToJsonl } from '../apps/cli/src/export.js';
import { ensureHost, restartHost } from '../apps/cli/src/host-launcher.js';
import { composeRuntime } from '../apps/runtime-host/src/composition.js';
import * as envProbe from '../apps/runtime-host/src/env-probe.js';
import { resolveActiveMode } from '../apps/runtime-host/src/modes.js';
import {
  formatProviderCatalog,
  hardLimits,
  parseProviderCatalog,
  parseProviderToml,
} from '../apps/runtime-host/src/provider-catalog.js';
import { createSandboxManager } from '../apps/runtime-host/src/sandbox-manager.js';
import { resolvePluginSessionPaths } from '../apps/runtime-host/src/session-paths.js';
import {
  callItem,
  modelFixture,
  nativeResponse,
  sseResponse,
  textItem,
} from './fixtures/responses-fixtures.js';
import { listenLoopbackFixture } from './fixtures/fixture-server.js';

import ctfManifest from '../plugins/saturn-plugin-ctf/package.json' with { type: 'json' };

const CTF_PLUGIN_ENTRY = path.resolve('plugins/saturn-plugin-ctf/index.mjs');

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function createModeHarness(
  respond: Parameters<typeof modelFixture>[0],
  {
    configToml,
    mode,
    configSource = 'user',
    sandboxRunner,
    streaming = false,
    hostCtfSandbox = false,
  }: {
    configToml?: string;
    mode?: string;
    configSource?: 'user' | 'workspace' | 'none';
    sandboxRunner?: ContainerRunner;
    streaming?: boolean;
    hostCtfSandbox?: boolean;
  } = {},
) {
  const directory = await mkdtemp(path.resolve('.tmp/single-host-mode-'));
  const root = path.join(directory, 'workspace');
  const home = path.join(directory, 'saturn-home');
  await mkdir(root, { recursive: true });
  await mkdir(home, { recursive: true });
  await writeFile(path.join(home, 'package.json'), '{}', 'utf8');

  vi.spyOn(envProbe, 'probeHostEnvironment').mockResolvedValue({
    platform: process.platform,
    arch: process.arch,
    pathSep: path.sep,
    workspaceRoot: root,
    availableReadonlyCommands: [],
    missingReadonlyCommands: [],
    availableRuntimes: [],
    isGitRepo: false,
  });
  vi.spyOn(envProbe, 'collectWorkspaceSnapshot').mockResolvedValue({
    workspaceEntries: [],
    isGitRepo: false,
  });

  vi.stubEnv('SATURN_HOME', home);
  vi.stubEnv('SATURN_PROVIDER_PROFILE', undefined);
  vi.stubEnv('SATURN_MODE_TEST_KEY', 'fixture-only-key');

  const fixture = await modelFixture(respond);
  const defaultToml = formatProviderCatalog(
    parseProviderCatalog({
      version: 1,
      default_profile: 'fixture',
      workspace_tools: true,
      ...(hostCtfSandbox
        ? {
            modes: {
              'ctf@1': {
                sandbox: {
                  backend: 'host',
                  scope: 'none',
                },
              },
            },
          }
        : {}),
      profiles: {
        fixture: {
          provider_id: 'fixture',
          revision: '1',
          codec_version: 1,
          base_url: fixture.baseURL,
          model_id: 'fixed',
          credential_ref: 'env:SATURN_MODE_TEST_KEY',
          capabilities: { ...fixture.profile.models.fixed, streaming },
        },
      },
    }),
  );

  let configFile: string | undefined;
  if (configSource !== 'none') {
    configFile =
      configSource === 'workspace'
        ? path.join(root, '.saturn', 'config.toml')
        : path.join(home, 'config.toml');
    await mkdir(path.dirname(configFile), { recursive: true });
    await writeFile(configFile, configToml ?? defaultToml, 'utf8');
  }

  let store: Awaited<ReturnType<typeof openSqliteStore>> | undefined;
  let host: Awaited<ReturnType<typeof composeRuntime>> | undefined;

  async function start(overrideMode = mode) {
    store = await openSqliteStore({ filename: path.join(root, 'runtime.sqlite'), instanceId: randomUUID() });
    host = await composeRuntime(store, root, {
      ...(configSource === 'user' && configFile ? { configFile } : {}),
      ...(overrideMode ? { mode: overrideMode } : {}),
      ...(sandboxRunner ? { sandboxRunner } : {}),
    });
    await host.recover();
  }

  async function stop() {
    try {
      await host?.close();
    } finally {
      host = undefined;
      await store?.close();
      store = undefined;
    }
  }

  function send(command: HostCommand, commandId = randomUUID() as CommandId) {
    return host!.handle({
      protocolVersion: 1,
      requestId: randomUUID(),
      commandId,
      command,
    });
  }

  async function createWorkspaceAndSession() {
    const { workspaceId } = (await send({
      type: 'workspace.create',
      rootUri: pathToFileURL(root).href,
    })) as { workspaceId: WorkspaceId };
    const { sessionId } = (await send({ type: 'session.create', workspaceId, title: 'Mode test' })) as {
      sessionId: SessionId;
    };
    return { workspaceId, sessionId };
  }

  return {
    directory,
    root,
    home,
    configFile,
    fixture,
    start,
    stop,
    send,
    createWorkspaceAndSession,
    get host() {
      return host!;
    },
    get store() {
      return store!;
    },
    waitFor: (runId: RunId, status: string) =>
      expect.poll(async () => (await store!.stateReader.run(runId)).status, { timeout: 10000 }).toBe(status),
    async close() {
      try {
        await stop();
      } finally {
        await fixture.close();
        await rm(directory, { recursive: true, force: true });
      }
    },
  };
}

it('steers after a live tool and during inference while answering side questions without SQLite writes', async () => {
  let finishTool!: () => void;
  let finishStream!: () => void;
  const toolGate = new Promise<void>((resolve) => {
    finishTool = resolve;
  });
  const streamGate = new Promise<void>((resolve) => {
    finishStream = resolve;
  });
  let toolStarted = false;
  let toolDisconnected = false;
  const tool = createServer((_request, response) => {
    toolStarted = true;
    response.on('close', () => {
      toolDisconnected = !response.writableEnded;
    });
    void toolGate.then(() => response.end('settled tool result'));
  });
  const toolAddress = await listenLoopbackFixture(tool);
  const question = 'side-only question marker';
  const answer = 'side-only answer marker';
  const firstSteer = 'steering after the tool';
  const secondSteer = 'steering during the stream';
  const provisional = 'uncommitted streaming text';
  const mainProviderState = 'main-provider-turn-state';
  let streamStarted = false;
  const f = await createModeHarness(
    (body) => {
      const prompt = JSON.stringify(body.input);
      if (prompt.includes(question))
        return {
          response: nativeResponse([textItem(answer)]),
          headers: { 'x-codex-turn-state': 'side-provider-turn-state' },
        };
      if (prompt.includes(secondSteer))
        return { sse: true, text: sseResponse(nativeResponse([textItem('steered final answer')])) };
      if (prompt.includes(firstSteer)) {
        const partial = nativeResponse([textItem(provisional)]);
        return {
          sse: true,
          chunks: (async function* () {
            yield sseResponse(partial, { truncate: true });
            streamStarted = true;
            await streamGate;
            yield sseResponse(partial);
          })(),
        };
      }
      return {
        sse: true,
        text: sseResponse(nativeResponse([callItem('wait_tool')])),
        headers: { 'x-codex-turn-state': mainProviderState },
      };
    },
    { streaming: true },
  );

  try {
    await writeFile(
      path.join(f.home, 'wait-tool.mjs'),
      `
      export default {
        id: 'wait-tool', version: '1.0.0', kind: 'saturn-registrar', apiVersion: 1,
        setup(api) {
          api.registerTool({
            name: 'wait_tool', version: '1.0.0', description: 'Wait for a test tool result',
            inputSchema: { type: 'object', properties: {}, additionalProperties: false },
            source: { kind: 'plugin', sourceId: 'wait-tool' },
            effects: 'read', supportsIdempotencyKey: true, supportsReconcile: false,
            concurrency: 'parallel', timeoutMs: 10000,
          }, {
            async invoke() {
              const response = await fetch('http://127.0.0.1:${toolAddress.port}');
              return { effect: 'none', outcome: { status: 'success', content: [{ type: 'text', text: await response.text() }] } };
            },
          });
        },
      };
    `,
    );
    await writeFile(
      f.configFile!,
      `${await readFile(f.configFile!, 'utf8')}
[modes."default@1".plugins.wait-tool]
enabled = true
entry = "./wait-tool.mjs"
allowed_tools = ["wait_tool"]
read_only_tools = ["wait_tool"]
`,
    );
    await f.start();
    const { workspaceId, sessionId } = await f.createWorkspaceAndSession();
    const { runId } = (await f.send({
      type: 'run.submit',
      input: {
        workspaceId,
        sessionId,
        content: [{ type: 'text', text: 'original start prompt' }],
        config: { streamText: true, continuation: { enabled: false } },
      },
    })) as { runId: RunId };
    const { route } = await f.store.environmentReader.load(runId);
    async function steer(content: string, commandId?: CommandId) {
      const command = { type: 'run.steer', runId, agentSessionId: route.agentSessionId, content } as const;
      const result = await f.send(command, commandId);
      expect(validHostCommandResult(command, result)).toBe(true);
      return result;
    }
    const db = new DatabaseSync(path.join(f.root, 'runtime.sqlite'), { readOnly: true });
    try {
      const counts = () => ({
        events: db.prepare('SELECT count(*) AS count FROM events').get(),
        messages: db.prepare('SELECT count(*) AS count FROM session_messages').get(),
      });
      async function askWhileRunning(prefix: Record<string, unknown>, targetAgent = false) {
        const before = counts();
        const command = {
          type: 'session.btw',
          sessionId,
          question,
          ...(targetAgent ? { agentSessionId: route.agentSessionId } : {}),
        } as const;
        const result = await f.send(command);
        expect(validHostCommandResult(command, result)).toBe(true);
        expect(result).toEqual({ answer });
        expect(counts()).toEqual(before);
        expect((await f.store.stateReader.run(runId)).status).toBe('running');
        const { body: wire, headers } = f.fixture.requests.at(-1)!;
        expect(wire.tools ?? []).toEqual([]);
        expect(wire.prompt_cache_key).toBe(prefix.prompt_cache_key);
        for (const name of ['session_id', 'conversation_id', 'x-codex-turn-state'])
          expect(headers[name]).toBeUndefined();
        expect(wire.instructions).toBe(prefix.instructions);
        expect((wire.input as unknown[]).slice(0, -1)).toEqual(prefix.input);
        expect(JSON.stringify(wire.input)).toContain('No tools are available');
      }

      await expect.poll(() => toolStarted, { timeout: 8000 }).toBe(true);
      await askWhileRunning(f.fixture.requests[0]!.body);
      const commandId = randomUUID() as CommandId;
      expect(await steer(firstSteer, commandId)).toEqual({ runId, accepted: true });
      expect(await steer(firstSteer, commandId)).toEqual({ runId, accepted: true });
      expect(toolDisconnected).toBe(false);
      expect(f.fixture.requests).toHaveLength(2);
      finishTool();
      await expect.poll(() => streamStarted, { timeout: 8000 }).toBe(true);
      const { body: beforeSteer, headers: mainHeaders } = f.fixture.requests.at(-1)!;
      expect(mainHeaders['x-codex-turn-state']).toBe(mainProviderState);
      expect(JSON.stringify(beforeSteer.input)).toContain('settled tool result');
      await askWhileRunning(beforeSteer, true);
      expect(await steer(secondSteer)).toEqual({ runId, accepted: true });
      await f.waitFor(runId, 'completed');

      const finalInput = f.fixture.requests.at(-1)!.body.input as unknown[];
      expect(f.fixture.requests.at(-1)!.headers['x-codex-turn-state']).toBe(mainProviderState);
      expect(finalInput.slice(0, -1)).toEqual(beforeSteer.input);
      expect(JSON.stringify(finalInput.at(-1))).toContain(secondSteer);
      expect(
        finalInput.map((item) => JSON.stringify(item)).filter((item) => item.includes(firstSteer)),
      ).toHaveLength(1);
      const [turn] = await f.store.stateReader.turns(runId);
      expect(
        (await f.store.stateReader.modelAttempts(turn!.id)).map((attempt) =>
          attempt.status === 'failed' ? attempt.error.code : attempt.status,
        ),
      ).toEqual(['responded', 'steered', 'responded']);
      const { messages } = (await f.send({ type: 'session.history', sessionId, limit: 20 })) as {
        messages: unknown[];
      };
      expect(JSON.stringify(messages)).toContain(firstSteer);
      expect(JSON.stringify(messages)).toContain(secondSteer);
      const persisted = JSON.stringify([
        db.prepare('SELECT payload_json FROM events').all(),
        db.prepare('SELECT message_json FROM session_messages').all(),
      ]);
      for (const ephemeral of [question, answer, provisional]) expect(persisted).not.toContain(ephemeral);
      expect(persisted).toContain('settled tool result');
    } finally {
      db.close();
    }
  } finally {
    finishTool();
    finishStream();
    await f.close();
    await new Promise<void>((resolve) => tool.close(() => resolve()));
  }
}, 30000);

it('loads ctf@1, invokes its tools, and omits registered credentials from the CLI JSONL export', async () => {
  const token = 'opaque-platform-token-for-demo';
  const platform = createServer((req, res) => {
    if (req.headers.authorization !== `Token ${token}` || req.url !== '/api/v1/challenges') {
      return void res.writeHead(401).end();
    }
    res.end(JSON.stringify({ success: true, data: [] }));
  });
  const { port } = await listenLoopbackFixture(platform);
  let step = 0;
  const calls = [
    callItem('ctf_scan_workspace', '{}', 'ctf-scan'),
    callItem('ctf_board_init', '{"title":"Local board"}', 'ctf-init'),
    callItem(
      'ctf_platform_connect',
      JSON.stringify({
        platform: 'ctfd',
        baseUrl: `http://127.0.0.1:${port}`,
        auth: { token },
      }),
      'ctf-connect',
    ),
  ];
  const harness = await createModeHarness(() => {
    const call = calls[step++];
    return { response: call ? nativeResponse([call]) : nativeResponse() };
  });
  try {
    await mkdir(path.join(harness.root, 'task_01'));
    await writeFile(path.join(harness.root, 'task_01', 'README.md'), 'Fixture task');
    await writeFile(
      harness.configFile!,
      `${await readFile(harness.configFile!, 'utf8')}\n[modes."ctf@1"]\nboard_port = 0\nmax_active_challenges = 2\n[modes."ctf@1".sandbox]\nbackend = "host"\nscope = "none"\n`,
    );
    await harness.start('ctf');
    expect(harness.host.status.activeMode).toMatchObject({ ref: 'ctf@1', displayName: '多题并行编排模式' });
    expect(harness.host.status.plugins).toEqual([
      { id: 'ctf', version: ctfManifest.version, kind: 'saturn-registrar', status: 'active' },
    ]);
    const { workspaceId, sessionId } = await harness.createWorkspaceAndSession();
    const { runId } = (await harness.send({
      type: 'run.submit',
      input: {
        workspaceId,
        sessionId,
        permissionMode: 'full',
        content: [{ type: 'text', text: `Fixture credential ${token}` }],
      },
    })) as { runId: RunId };
    await harness.waitFor(runId, 'completed');
    const requests = JSON.stringify(harness.fixture.requests);
    expect(requests).toContain('ctf_board_update');
    expect(requests).toContain('connected');
    const { pluginDataDir } = resolvePluginSessionPaths(harness.root, sessionId, 'ctf');
    const board = JSON.parse(await readFile(path.join(pluginDataDir, 'board.json'), 'utf8'));
    expect(board).toMatchObject({
      metadata: { title: 'Local board' },
      settings: { maxActiveChallenges: 2 },
      challenges: [{ id: 'task_01', description: 'Fixture task' }],
    });
    await harness.stop();
    await harness.start('ctf');
    const exported = await exportSessionToJsonl({
      workdir: harness.root,
      sessionId,
      sendCommand: async <T>(command: unknown) => (await harness.send(command as HostCommand)) as T,
    });
    const lines = await readFile(exported.path, 'utf8');
    expect(lines).toContain('Fixture credential [REDACTED]');
    expect(lines).not.toContain(token);
  } finally {
    await harness.close();
    const closed = new Promise<void>((resolve) => platform.close(() => resolve()));
    platform.closeAllConnections();
    await closed;
  }
}, 30000);

describe('Single-Host, Single-Mode runtime architecture', () => {
  it('freezes context from the selected mode and preserves the committed snapshot across restarts', async () => {
    const f = await createModeHarness(() => ({ response: nativeResponse() }), { mode: 'review' });
    try {
      const config = await readFile(f.configFile!, 'utf8');
      const skillDir = path.join(f.root, 'skills', 'review');
      await mkdir(skillDir, { recursive: true });
      const skillFile = path.join(skillDir, 'SKILL.md');
      await writeFile(skillFile, 'Review the original labels.');
      await writeFile(
        f.configFile!,
        `${config}
[modes."review@1"]
instructions = "Review using the first checklist."
allowed_tools = []

[skills."review@1"]
path = "skills/review/SKILL.md"
`,
      );
      await f.start();
      const { workspaceId, sessionId } = await f.createWorkspaceAndSession();
      const submit = async () => {
        const { runId } = (await f.send({
          type: 'run.submit',
          input: {
            workspaceId,
            sessionId,
            config: { modeRef: 'review' },
            permissionMode: 'full',
            content: [{ type: 'text', text: 'Review the labels.' }],
            skillRefs: ['review@1'],
          },
        })) as { runId: RunId };
        await f.waitFor(runId, 'completed');
        return runId;
      };
      const original = await submit();
      const snapshot = async (runId: RunId) =>
        (await f.store.environmentReader.load(runId)).config.contextExtensions;
      const first = {
        mode: { ref: 'review@1', instructions: 'Review using the first checklist.', allowedTools: [] },
        skills: [{ ref: 'review@1', instructions: 'Review the original labels.', resources: [] }],
      };
      expect(await snapshot(original)).toEqual(first);

      await f.stop();
      await writeFile(skillFile, 'Review the updated labels.');
      await writeFile(
        f.configFile!,
        `${await readFile(f.configFile!, 'utf8')}
[modes."review@2".prompts]
instructions = "Review using the second checklist."

[modes."review@2".tools]
denied_tools = ["write_file"]
`,
      );
      await f.start();
      const updated = await submit();
      expect(await snapshot(updated)).toEqual({
        mode: {
          ref: 'review@2',
          instructions: 'Review using the second checklist.',
          deniedTools: ['write_file'],
        },
        skills: [{ ref: 'review@1', instructions: 'Review the updated labels.', resources: [] }],
      });
      expect(await snapshot(original)).toEqual(first);
    } finally {
      await f.close();
    }
  });

  it('rejects top-level [plugins.*]/[plugin_tools.*], isolates modes, and activates built-in ctf@1 zero-config', async () => {
    const configWithTopLevelPlugin = `
version = 1
default_profile = "fixture"
workspace_tools = true

[profiles.fixture]
provider_id = "fixture"
revision = "1"
codec_version = 1
base_url = "http://localhost/v1"
model_id = "fixed"
credential_ref = "env:SATURN_MODE_TEST_KEY"

[plugins.ctf]
enabled = true
entry = ${JSON.stringify(CTF_PLUGIN_ENTRY)}
`;
    expect(() => parseProviderToml(configWithTopLevelPlugin)).toThrow(
      expect.objectContaining({ code: 'INVALID_CONFIG' }),
    );
    expect(() =>
      parseProviderToml(
        `${configWithTopLevelPlugin.replace('[plugins.ctf]\nenabled = true\nentry = ' + JSON.stringify(CTF_PLUGIN_ENTRY), '[plugin_tools.ctf]\nallowed_tools = ["ctf_board_status"]')}`,
      ),
    ).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }));

    const configWithOtherModeCtf = `
version = 1
default_profile = "fixture"
workspace_tools = true

[profiles.fixture]
provider_id = "fixture"
revision = "1"
codec_version = 1
base_url = "__BASE_URL__"
model_id = "fixed"
credential_ref = "env:SATURN_MODE_TEST_KEY"

[modes."other@1".plugins.ctf]
enabled = true
entry = ${JSON.stringify(CTF_PLUGIN_ENTRY)}
allowed_tools = ["ctf_board_status"]
`;
    const f = await createModeHarness(() => ({ response: nativeResponse() }));
    try {
      await writeFile(
        f.configFile!,
        configWithOtherModeCtf.replace('__BASE_URL__', f.fixture.baseURL),
        'utf8',
      );
      await f.start('default@1');
      expect(f.host.status.activeMode).toMatchObject({
        ref: 'default@1',
        displayName: '通用开发模式',
      });
      expect(f.host.status.availableModes).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ ref: 'default@1', displayName: '通用开发模式' }),
          expect.objectContaining({ ref: 'ctf@1', displayName: '多题并行编排模式' }),
        ]),
      );
      expect(f.host.status.availableModes.map((m) => m.ref)).not.toContain('security@1');
      expect(f.host.status.availableModes.map((m) => m.ref)).not.toContain('cve-repro@1');
      expect(f.host.status.plugins).toEqual([]);

      const { workspaceId, sessionId } = await f.createWorkspaceAndSession();
      const defaultRun = (await f.send({
        type: 'run.submit',
        input: {
          workspaceId,
          sessionId,
          permissionMode: 'full',
          content: [{ type: 'text', text: 'Regular coding task' }],
        },
      })) as { runId: RunId };
      await f.waitFor(defaultRun.runId, 'completed');
      const req0 = f.fixture.requests[0]!.body;
      const toolNames0 = ((req0.tools as { name: string }[]) ?? []).map((t) => t.name);
      expect(toolNames0.some((name) => name.startsWith('ctf_'))).toBe(false);
      expect(String(req0.instructions)).not.toContain('<ctf_coordinator_policy>');
      expect(String(req0.instructions)).not.toContain('<ctf_worker_policy>');
    } finally {
      await f.close();
    }

    // Built-in ctf@1 works via short name 'ctf' with zero plugin configuration in config
    const ctf = await createModeHarness(
      (body) => {
        const hasSpawn = ((body.tools as { name: string }[]) ?? []).some((t) => t.name === 'spawn_team');
        if (hasSpawn && ctf.fixture.requests.length === 1) {
          return {
            response: nativeResponse([
              callItem(
                'spawn_team',
                JSON.stringify({
                  reason: 'Verify worker prompt isolation',
                  members: [
                    { id: 'ctf-worker', parent: 'main', workSubpath: 'chal-a', task: 'Probe target' },
                  ],
                }),
              ),
            ]),
          };
        }
        return { response: nativeResponse() };
      },
      { mode: 'ctf' },
    );
    try {
      await mkdir(path.join(ctf.root, 'chal-a'), { recursive: true });
      await writeFile(path.join(ctf.root, 'chal-a', 'README.md'), '# Challenge A\n', 'utf8');
      await writeFile(
        ctf.configFile!,
        formatProviderCatalog(
          parseProviderCatalog({
            version: 1,
            default_profile: 'fixture',
            workspace_tools: true,
            modes: {
              'ctf@1': {
                sandbox: { backend: 'host', scope: 'none' },
                team: { async_coordinator: false },
              },
            },
            profiles: {
              fixture: {
                provider_id: 'fixture',
                revision: '1',
                codec_version: 1,
                base_url: ctf.fixture.baseURL,
                model_id: 'fixed',
                credential_ref: 'env:SATURN_MODE_TEST_KEY',
                capabilities: { ...ctf.fixture.profile.models.fixed, streaming: false },
              },
            },
          }),
        ),
        'utf8',
      );
      await ctf.start();
      expect(ctf.host.status.activeMode).toMatchObject({
        ref: 'ctf@1',
        displayName: '多题并行编排模式',
      });
      expect(ctf.host.status.plugins).toEqual([
        { id: 'ctf', version: ctfManifest.version, kind: 'saturn-registrar', status: 'active' },
      ]);
      const { workspaceId, sessionId } = await ctf.createWorkspaceAndSession();
      const ctfRun = (await ctf.send({
        type: 'run.submit',
        input: {
          workspaceId,
          sessionId,
          permissionMode: 'full',
          content: [{ type: 'text', text: 'Analyze CTF workspace' }],
        },
      })) as { runId: RunId };
      await ctf.waitFor(ctfRun.runId, 'completed');

      const mainReq = ctf.fixture.requests[0]!.body;
      const mainTools = ((mainReq.tools as { name: string }[]) ?? []).map((t) => t.name);
      expect(mainTools).toEqual(
        expect.arrayContaining([
          'ctf_record_fact',
          'ctf_record_hypothesis',
          'ctf_query_ledger',
          'ctf_board_status',
          'ctf_scan_workspace',
          'shell',
          'start_process',
          'read_process',
          'write_process',
          'stop_process',
        ]),
      );
      expect(mainTools).not.toContain('run_readonly_command');
      expect(mainTools).not.toContain('run_process');
      expect(String(mainReq.instructions)).toContain('CTF mode discipline (global):');
      expect(String(mainReq.instructions)).toContain('<ctf_coordinator_policy>');
      expect(String(mainReq.instructions)).not.toContain('<ctf_worker_policy>');

      const workerReq = ctf.fixture.requests.find((req) =>
        String(req.body.instructions ?? '').includes('<ctf_worker_policy>'),
      );
      expect(workerReq).toBeDefined();
      const workerTools = ((workerReq!.body.tools as { name: string }[]) ?? []).map((t) => t.name);
      expect(workerTools).toContain('shell');
      expect(workerTools).toContain('start_process');
      expect(workerTools).not.toContain('run_readonly_command');
      expect(workerTools).not.toContain('run_process');
      expect(String(workerReq!.body.instructions)).toContain('CTF mode discipline (global):');
      expect(String(workerReq!.body.instructions)).toContain('<ctf_worker_policy>');
      expect(String(workerReq!.body.instructions)).not.toContain('<ctf_coordinator_policy>');
    } finally {
      await ctf.close();
    }
  }, 30000);

  it('merges user denied_tools overrides cleanly with built-in ctf@1 deniedTools', async () => {
    const f = await createModeHarness(() => ({ response: nativeResponse() }), { mode: 'ctf@1' });
    const overrideToml = formatProviderCatalog(
      parseProviderCatalog({
        version: 1,
        default_profile: 'fixture',
        workspace_tools: true,
        modes: {
          'ctf@1': {
            tools: {
              denied_tools: ['apply_patch'],
            },
            sandbox: {
              backend: 'host',
              scope: 'none',
            },
          },
        },
        profiles: {
          fixture: {
            provider_id: 'fixture',
            revision: '1',
            codec_version: 1,
            base_url: f.fixture.baseURL,
            model_id: 'fixed',
            credential_ref: 'env:SATURN_MODE_TEST_KEY',
            capabilities: { ...f.fixture.profile.models.fixed, streaming: false },
          },
        },
      }),
    );
    try {
      await writeFile(f.configFile!, overrideToml, 'utf8');
      await f.start('ctf@1');
      const { workspaceId, sessionId } = await f.createWorkspaceAndSession();
      const { runId } = (await f.send({
        type: 'run.submit',
        input: {
          workspaceId,
          sessionId,
          permissionMode: 'full',
          content: [{ type: 'text', text: 'Check merged deniedTools' }],
        },
      })) as { runId: RunId };
      await f.waitFor(runId, 'completed');
      const toolNames = ((f.fixture.requests[0]!.body.tools as { name: string }[]) ?? []).map((t) => t.name);
      expect(toolNames).toContain('shell');
      expect(toolNames).toContain('start_process');
      expect(toolNames).not.toContain('run_readonly_command');
      expect(toolNames).not.toContain('run_process');
      expect(toolNames).not.toContain('apply_patch');
    } finally {
      await f.close();
    }
  }, 30000);

  it('enforces MODE_MISMATCH on run.submit and checkpoint run.resume', async () => {
    const f = await createModeHarness(() => ({ response: nativeResponse() }), {
      mode: 'default@1',
      hostCtfSandbox: true,
    });
    try {
      await f.start();
      const { workspaceId, sessionId } = await f.createWorkspaceAndSession();

      await expect(
        f.send({
          type: 'run.submit',
          input: {
            workspaceId,
            sessionId,
            permissionMode: 'full',
            config: { modeRef: 'ctf@1' },
            content: [{ type: 'text', text: 'Wrong mode' }],
          },
        }),
      ).rejects.toMatchObject({ code: 'MODE_MISMATCH' });

      // Create a failed checkpointed run under default@1
      const { runId } = (await f.send({
        type: 'run.submit',
        input: {
          workspaceId,
          sessionId,
          permissionMode: 'full',
          config: {
            modeRef: 'default',
            limits: {
              maxModelAttempts: 1,
              maxToolCalls: 0,
              maxSteps: 0,
              maxTotalTokens: 0,
              modelTimeoutMs: 5000,
              toolTimeoutMs: 5000,
              maxParallelTools: 2,
            },
          },
          content: [{ type: 'text', text: 'Run in default mode' }],
        },
      })) as { runId: RunId };
      await f.waitFor(runId, 'completed');

      // Now restart Host in ctf@1 and verify default@1 submission is rejected with MODE_MISMATCH
      await f.stop();
      await f.start('ctf@1');
      await expect(
        f.send({
          type: 'run.submit',
          input: {
            workspaceId,
            sessionId,
            permissionMode: 'full',
            config: { modeRef: 'default@1' },
            content: [{ type: 'text', text: 'Wrong mode on ctf host' }],
          },
        }),
      ).rejects.toMatchObject({ code: 'MODE_MISMATCH' });

      // Short name 'ctf' matches ctf@1
      const okRun = (await f.send({
        type: 'run.submit',
        input: {
          workspaceId,
          sessionId,
          permissionMode: 'full',
          config: { modeRef: 'ctf' },
          content: [{ type: 'text', text: 'Matching short mode' }],
        },
      })) as { runId: RunId };
      await f.waitFor(okRun.runId, 'completed');
    } finally {
      await f.close();
    }
  }, 20000);

  it('rejects checkpoint run.resume when Host mode differs from original run mode', async () => {
    const f = await createModeHarness(
      () => ({ response: nativeResponse([callItem('todo_write', '{"todos":[]}', 't1')]) }),
      { mode: 'default@1', hostCtfSandbox: true },
    );
    try {
      await f.start();
      const { workspaceId, sessionId } = await f.createWorkspaceAndSession();
      const { runId } = (await f.send({
        type: 'run.submit',
        input: {
          workspaceId,
          sessionId,
          permissionMode: 'full',
          config: {
            limits: {
              maxModelAttempts: 1,
              maxToolCalls: 10,
              maxSteps: 10,
              maxTotalTokens: 100000,
              modelTimeoutMs: 5000,
              toolTimeoutMs: 5000,
              maxParallelTools: 2,
            },
          },
          content: [{ type: 'text', text: 'Fail at attempt limit' }],
        },
      })) as { runId: RunId };
      await f.waitFor(runId, 'failed');

      await f.stop();
      await f.start('ctf@1');
      await expect(f.send({ type: 'run.resume', runId })).rejects.toMatchObject({ code: 'MODE_MISMATCH' });
    } finally {
      await f.close();
    }
  }, 20000);

  it('assembles custom ModeDefinition prompt overrides, tool layers, denied_tools, and inline plugins', async () => {
    const f = await createModeHarness(() => ({ response: nativeResponse() }), { mode: 'custom@1' });
    const inlinePlugin = path.join(f.home, 'inline-plugin.mjs');
    await writeFile(
      inlinePlugin,
      `export default {
        id: 'inline-demo',
        version: '1.0.0',
        kind: 'saturn-registrar',
        apiVersion: 1,
        setup(api) {
          api.registerTool({
            name: 'inline_probe',
            version: '1.0.0',
            description: 'Inline plugin probe',
            inputSchema: { type: 'object', properties: {}, additionalProperties: false },
            source: { kind: 'plugin', sourceId: 'inline-demo' },
            effects: 'read',
            supportsIdempotencyKey: true,
            supportsReconcile: false,
            concurrency: 'parallel',
            timeoutMs: 1000,
          }, {
            async invoke() {
              return { effect: 'none', outcome: { status: 'success', content: [{ type: 'text', text: 'ok' }] } };
            },
          });
        },
      };`,
      'utf8',
    );
    const customToml = `
version = 1
default_profile = "fixture/gpt-4.1"

[providers.fixture]
base_url = "${f.fixture.baseURL}"
credential_ref = "env:SATURN_MODE_TEST_KEY"
models = ["gpt-4.1"]

[providers.fixture.model_overrides."gpt-4.1"]
streaming = false

[modes."custom@1"]
display_name = "自定义审计模式"
description = "仅文件工具与内联插件，禁用进程和内置代理工具"

[modes."custom@1".prompts]
instructions = "Focus strictly on static inspection."
core = { mode = "replace", text = "CUSTOM_CORE_PROMPT" }
execution_policy = { mode = "append", text = "CUSTOM_EXEC_APPEND" }

[[modes."custom@1".prompts.roles.main]]
id = "custom-main-role"
mode = "replace"
text = "CUSTOM_MAIN_ROLE_ONLY"

[modes."custom@1".tools]
workspace_tools = true
process_manager = false
builtin_agent_tools = false
denied_tools = ["write_file", "edit_file", "apply_patch"]
permission_mode = "full"

[modes."custom@1".plugins.inline-demo]
enabled = true
entry = "./inline-plugin.mjs"
allowed_tools = ["inline_probe"]
read_only_tools = ["inline_probe"]
`;
    expect(() => parseProviderToml(customToml)).not.toThrow();
    try {
      await writeFile(f.configFile!, customToml, 'utf8');
      await f.start();
      expect(f.host.status.activeMode).toEqual({
        ref: 'custom@1',
        displayName: '自定义审计模式',
        description: '仅文件工具与内联插件，禁用进程和内置代理工具',
      });
      expect(f.host.status.plugins).toEqual([
        { id: 'inline-demo', version: '1.0.0', kind: 'saturn-registrar', status: 'active' },
      ]);

      const { workspaceId, sessionId } = await f.createWorkspaceAndSession();
      // Notice permissionMode omitted: inherited from mode.tools.permission_mode = 'full'
      const { runId } = (await f.send({
        type: 'run.submit',
        input: {
          workspaceId,
          sessionId,
          content: [{ type: 'text', text: 'Inspect files' }],
        },
      })) as { runId: RunId };
      await f.waitFor(runId, 'completed');

      const req = f.fixture.requests[0]!.body;
      const instructions = String(req.instructions);
      expect(instructions).toContain('CUSTOM_CORE_PROMPT');
      expect(instructions).not.toContain('You are an AI agent running in Saturn');
      expect(instructions).toContain('Execution discipline:');
      expect(instructions).toContain('CUSTOM_EXEC_APPEND');
      expect(instructions).toContain('Focus strictly on static inspection.');
      expect(instructions).toContain('CUSTOM_MAIN_ROLE_ONLY');

      const toolNames = ((req.tools as { name: string }[]) ?? []).map((t) => t.name);
      expect(toolNames).toContain('read_file');
      expect(toolNames).toContain('inline_probe');
      for (const forbidden of [
        'run_process',
        'start_process',
        'shell',
        'spawn_team',
        'todo_write',
        'write_file',
        'edit_file',
        'apply_patch',
      ]) {
        expect(toolNames).not.toContain(forbidden);
      }
    } finally {
      await f.close();
    }
  }, 20000);

  it.each([
    {
      label: 'built-in grants from a workspace plugin list',
      configSource: 'workspace',
      grantToml: '[modes."ctf@1"]\nplugins = ["ctf"]',
      outcome: 'success',
    },
    {
      label: 'an explicit grant from an untrusted mode',
      configSource: 'workspace',
      grantToml: '[modes."ctf@1".plugins.ctf]\nallowed_tools = ["ctf_board_status"]',
      outcome: 'denied',
    },
    {
      label: 'a trusted mode grant narrowing built-in grants',
      configSource: 'user',
      grantToml: `[modes."ctf@1".plugins.ctf]
allowed_tools = ["ctf_board_status"]
read_only_tools = ["ctf_board_status"]`,
      outcome: 'success',
    },
    {
      label: 'an explicitly empty trusted mode grant',
      configSource: 'user',
      grantToml: '[modes."ctf@1".plugins.ctf]\nallowed_tools = []',
      outcome: 'denied',
    },
  ] as const)('preserves $label', async ({ configSource, grantToml, outcome }) => {
    const f = await createModeHarness(
      (_request, index) => ({
        response: nativeResponse(index === 0 ? [callItem('ctf_board_status', '{}')] : undefined),
      }),
      { configSource, mode: 'ctf', hostCtfSandbox: true },
    );
    try {
      const existing = await readFile(f.configFile!, 'utf8');
      await writeFile(f.configFile!, `${existing}\n${grantToml}\n`, 'utf8');
      await f.start();
      const { workspaceId, sessionId } = await f.createWorkspaceAndSession();
      const { runId } = (await f.send({
        type: 'run.submit',
        input: {
          workspaceId,
          sessionId,
          permissionMode: 'full',
          content: [{ type: 'text', text: 'Read the fixture board status' }],
        },
      })) as { runId: RunId };
      await f.waitFor(runId, 'completed');
      const details = await f.store.runDetails(runId);
      expect(details.tools.map((execution) => execution.result?.outcome.status)).toEqual([outcome]);
    } finally {
      await f.close();
    }
  });

  it('uses the same numeric mode selection when starting and reattaching to a Host', async () => {
    const f = await createModeHarness(() => ({ response: nativeResponse() }));
    let managed: Awaited<ReturnType<typeof ensureHost>> | undefined;
    try {
      vi.stubEnv('SATURN_HOST_ENTRY', path.resolve('apps/runtime-host/dist/index.js'));
      const config = await readFile(f.configFile!, 'utf8');
      await writeFile(f.configFile!, `${config}\n[modes."review@2"]\n[modes."review@10"]\n`, 'utf8');

      managed = await ensureHost(f.root, { config: f.configFile!, mode: 'review' });
      expect(managed.status.activeMode?.ref).toBe('review@10');
      await expect(ensureHost(f.root, { mode: 'review' })).resolves.toMatchObject({
        owned: false,
        status: { activeMode: { ref: 'review@10' } },
      });
      await expect(ensureHost(f.root, { mode: 'review@2' })).rejects.toMatchObject({
        code: 'MODE_MISMATCH',
      });
    } finally {
      await managed?.stop?.();
      await f.close();
    }
  }, 30000);

  it('switches Host mode on restart while preserving session state', async () => {
    const f = await createModeHarness(() => ({ response: nativeResponse() }), { hostCtfSandbox: true });
    let managed = undefined as Awaited<ReturnType<typeof ensureHost>> | undefined;
    try {
      vi.stubEnv('SATURN_HOST_ENTRY', path.resolve('apps/runtime-host/dist/index.js'));
      managed = await ensureHost(f.root, { config: f.configFile!, mode: 'default' });
      expect(managed.status.activeMode).toMatchObject({
        ref: 'default@1',
        displayName: '通用开发模式',
      });
      expect(managed.status.plugins).toEqual([]);

      const ws = await request(
        f.root,
        { type: 'workspace.create', rootUri: pathToFileURL(f.root).href },
        randomUUID(),
      );
      expect(ws.ok).toBe(true);
      if (!ws.ok) throw new Error(ws.error.code);
      const workspaceId = (ws.result as { workspaceId: string }).workspaceId;
      const sess = await request(
        f.root,
        { type: 'session.create', workspaceId, title: 'Persisted across mode switch' },
        randomUUID(),
      );
      expect(sess.ok).toBe(true);
      if (!sess.ok) throw new Error(sess.error.code);
      const sessionId = (sess.result as { sessionId: string }).sessionId;

      const switched = await restartHost(f.root, managed, {
        config: f.configFile!,
        mode: 'ctf',
      });
      managed = switched;
      expect(switched.status.activeMode).toMatchObject({
        ref: 'ctf@1',
        displayName: '多题并行编排模式',
      });
      expect(switched.status.plugins).toEqual([expect.objectContaining({ id: 'ctf', status: 'active' })]);

      const queried = await request(f.root, { type: 'session.query', sessionId }, randomUUID());
      expect(queried).toMatchObject({
        ok: true,
        result: { id: sessionId, title: 'Persisted across mode switch' },
      });
    } finally {
      await managed?.stop?.();
      await f.close();
    }
  }, 30000);

  it('uses the bundled built-in ctf plugin with [modes."ctf@1".plugins.ctf.config] and rejects top-level [plugins.ctf]', async () => {
    const f = await createModeHarness(() => ({ response: nativeResponse() }), { mode: 'ctf@1' });
    try {
      expect(() =>
        parseProviderToml(`
version = 1
default_profile = "fixture"
[profiles.fixture]
provider_id = "fixture"
revision = "1"
codec_version = 1
base_url = "http://localhost/v1"
model_id = "fixed"
credential_ref = "env:SATURN_MODE_TEST_KEY"
[plugins.ctf]
enabled = true
entry = "./stale.mjs"
`),
      ).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }));
      await writeFile(
        f.configFile!,
        formatProviderCatalog(
          parseProviderCatalog({
            version: 1,
            default_profile: 'fixture',
            workspace_tools: true,
            modes: {
              'ctf@1': {
                sandbox: { backend: 'host', scope: 'none' },
                plugins: {
                  ctf: {
                    config: { max_active_challenges: 2 },
                  },
                },
              },
            },
            profiles: {
              fixture: {
                provider_id: 'fixture',
                revision: '1',
                codec_version: 1,
                base_url: f.fixture.baseURL,
                model_id: 'fixed',
                credential_ref: 'env:SATURN_MODE_TEST_KEY',
                capabilities: { ...f.fixture.profile.models.fixed, streaming: false },
              },
            },
          }),
        ),
        'utf8',
      );

      await f.start('ctf@1');
      expect(f.host.status.activeMode).toMatchObject({
        ref: 'ctf@1',
        displayName: '多题并行编排模式',
      });
      expect(f.host.status.plugins).toEqual([
        { id: 'ctf', version: ctfManifest.version, kind: 'saturn-registrar', status: 'active' },
      ]);
      const { workspaceId, sessionId } = await f.createWorkspaceAndSession();
      const { runId } = (await f.send({
        type: 'run.submit',
        input: {
          workspaceId,
          sessionId,
          permissionMode: 'full',
          content: [{ type: 'text', text: 'Verify bundled ctf plugin precedence' }],
        },
      })) as { runId: RunId };
      await f.waitFor(runId, 'completed');

      const instructions = String(f.fixture.requests[0]!.body.instructions ?? '');
      expect(instructions).toContain('CTF mode discipline (global):');
      expect(instructions).toContain('<ctf_coordinator_policy>');
      const mainTools = ((f.fixture.requests[0]!.body.tools as { name: string }[]) ?? []).map((t) => t.name);
      expect(mainTools).toEqual(
        expect.arrayContaining(['ctf_board_status', 'ctf_scan_workspace', 'ctf_query_ledger']),
      );
    } finally {
      await f.close();
    }
  }, 30000);

  it('exposes configured Host web_search and web_fetch tools in ctf@1 mode only when [web_search] and API key are set', async () => {
    vi.stubEnv('SATURN_MODE_WEB_KEY', 'fixture-ctf-web-key');
    const unconfigured = await createModeHarness(() => ({ response: nativeResponse() }), {
      mode: 'ctf@1',
      hostCtfSandbox: true,
    });
    try {
      await unconfigured.start('ctf@1');
      const { workspaceId, sessionId } = await unconfigured.createWorkspaceAndSession();
      const { runId } = (await unconfigured.send({
        type: 'run.submit',
        input: {
          workspaceId,
          sessionId,
          permissionMode: 'full',
          content: [{ type: 'text', text: 'Verify ctf@1 hides web tools without [web_search]' }],
        },
      })) as { runId: RunId };
      await unconfigured.waitFor(runId, 'completed');

      const mainTools = ((unconfigured.fixture.requests[0]!.body.tools as { name: string }[]) ?? []).map(
        (t) => t.name,
      );
      expect(mainTools).toEqual(
        expect.arrayContaining([
          'ctf_record_fact',
          'ctf_query_ledger',
          'ctf_board_status',
          'shell',
          'start_process',
        ]),
      );
      expect(mainTools).not.toContain('web_search');
      expect(mainTools).not.toContain('web_fetch');
      expect(mainTools).not.toContain('run_readonly_command');
      expect(mainTools).not.toContain('run_process');
    } finally {
      await unconfigured.close();
    }

    const nativeFetch = globalThis.fetch;
    const mockSearch = vi.fn(async () =>
      Response.json([{ title: 'Advisory', url: 'https://example.test/cve', snippet: 'Public patch note' }]),
    );
    vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      if (String(input) === 'https://search-fixture.example.test/query') {
        expect(new Headers(init?.headers).get('authorization')).toBe('Bearer fixture-ctf-web-key');
        return mockSearch();
      }
      return nativeFetch(input, init);
    });

    const sec = await createModeHarness(
      (body) => {
        const hasSearchOutput = (
          (body.input as { type?: string; call_id?: string }[] | undefined) ?? []
        ).some((item) => item.type === 'function_call_output' && item.call_id === 'ctf-web-search');
        return {
          response: hasSearchOutput
            ? nativeResponse()
            : nativeResponse([callItem('web_search', '{"query":"CVE patch notes"}', 'ctf-web-search')]),
        };
      },
      { mode: 'ctf@1' },
    );
    try {
      await writeFile(
        sec.configFile!,
        formatProviderCatalog(
          parseProviderCatalog({
            version: 1,
            default_profile: 'fixture',
            workspace_tools: true,
            web_search: {
              provider: 'custom',
              base_url: 'https://search-fixture.example.test/query',
              api_key_env: 'SATURN_MODE_WEB_KEY',
            },
            modes: {
              'ctf@1': {
                sandbox: {
                  backend: 'host',
                  scope: 'none',
                },
              },
            },
            profiles: {
              fixture: {
                provider_id: 'fixture',
                revision: '1',
                codec_version: 1,
                base_url: sec.fixture.baseURL,
                model_id: 'fixed',
                credential_ref: 'env:SATURN_MODE_TEST_KEY',
                capabilities: { ...sec.fixture.profile.models.fixed, streaming: false },
              },
            },
          }),
        ),
        'utf8',
      );
      await sec.start('ctf@1');
      const { workspaceId, sessionId } = await sec.createWorkspaceAndSession();
      const { runId } = (await sec.send({
        type: 'run.submit',
        input: {
          workspaceId,
          sessionId,
          permissionMode: 'strict',
          content: [{ type: 'text', text: 'Look up public CVE patch notes' }],
        },
      })) as { runId: RunId };
      await sec.waitFor(runId, 'completed');

      const mainTools = ((sec.fixture.requests[0]!.body.tools as { name: string }[]) ?? []).map(
        (t) => t.name,
      );
      expect(mainTools).toEqual(
        expect.arrayContaining([
          'web_search',
          'web_fetch',
          'ctf_record_fact',
          'ctf_query_ledger',
          'ctf_board_status',
        ]),
      );
      expect(mainTools).not.toContain('run_readonly_command');
      expect(mainTools).not.toContain('run_process');
      expect(sec.fixture.requests).toHaveLength(2);
      const secondInput =
        (sec.fixture.requests[1]!.body.input as {
          type?: string;
          call_id?: string;
          output?: string;
        }[]) ?? [];
      expect(
        secondInput.some(
          (item) =>
            item.type === 'function_call_output' &&
            item.call_id === 'ctf-web-search' &&
            String(item.output ?? '').includes('Public patch note'),
        ),
      ).toBe(true);
      expect(mockSearch).toHaveBeenCalledOnce();
      expect(JSON.stringify(sec.fixture.requests)).not.toContain('fixture-ctf-web-key');
    } finally {
      await sec.close();
    }
  }, 30000);

  it('auto-loads web-search.env from SATURN_HOME without process.env export', async () => {
    const prevTavily = process.env.SATURN_TAVILY_API_KEY;
    delete process.env.SATURN_TAVILY_API_KEY;
    const sec = await createModeHarness(() => ({ response: nativeResponse() }), { mode: 'ctf@1' });
    try {
      await writeFile(
        path.join(sec.home, 'web-search.env'),
        'export SATURN_TAVILY_API_KEY="fixture-web-env-secret"\n',
        'utf8',
      );
      await writeFile(
        sec.configFile!,
        formatProviderCatalog(
          parseProviderCatalog({
            version: 1,
            default_profile: 'fixture',
            workspace_tools: true,
            web_search: {
              provider: 'tavily',
            },
            modes: {
              'ctf@1': {
                sandbox: {
                  backend: 'host',
                  scope: 'none',
                },
              },
            },
            profiles: {
              fixture: {
                provider_id: 'fixture',
                revision: '1',
                codec_version: 1,
                base_url: sec.fixture.baseURL,
                model_id: 'fixed',
                credential_ref: 'env:SATURN_MODE_TEST_KEY',
                capabilities: { ...sec.fixture.profile.models.fixed, streaming: false },
              },
            },
          }),
        ),
        'utf8',
      );
      await sec.start('ctf@1');
      const { workspaceId, sessionId } = await sec.createWorkspaceAndSession();
      const { runId } = (await sec.send({
        type: 'run.submit',
        input: {
          workspaceId,
          sessionId,
          permissionMode: 'full',
          content: [{ type: 'text', text: 'Verify web-search.env exposes web tools' }],
        },
      })) as { runId: RunId };
      await sec.waitFor(runId, 'completed');

      const mainTools = ((sec.fixture.requests[0]!.body.tools as { name: string }[]) ?? []).map(
        (t) => t.name,
      );
      expect(mainTools).toEqual(expect.arrayContaining(['web_search', 'web_fetch']));
    } finally {
      await sec.close();
      if (prevTavily === undefined) {
        delete process.env.SATURN_TAVILY_API_KEY;
      } else {
        process.env.SATURN_TAVILY_API_KEY = prevTavily;
      }
    }
  }, 30000);

  it('configures ctf@1 with isolated Docker sandbox, builtin agent tools, auto_submit pass-through, and role-scoped orchestration prompts', async () => {
    const { activeMode: defaultCtf } = resolveActiveMode(undefined, 'ctf@1');
    expect(defaultCtf.tools).toEqual({
      workspaceTools: true,
      builtinAgentTools: true,
      deniedTools: ['run_readonly_command', 'run_process'],
    });
    expect(defaultCtf.team).toEqual({
      maxDepth: 2,
      maxActiveDepth1: 3,
      maxConcurrency: 5,
      asyncCoordinator: true,
      coordinatorPollIntervalMs: 600_000,
      workerSoftCheckpointMs: 900_000,
    });
    expect(defaultCtf.sandbox).toMatchObject({
      backend: 'docker',
      scope: 'per_run_and_worker',
      image: 'saturn-sandbox:latest',
      network: 'bridge',
      resources: {
        diskSoftLimitMb: 8192,
      },
      fallbackPolicy: 'fail_closed',
      allowTargetServices: true,
      workerAllowTargetServices: true,
      allowedTargetCapabilities: ['SYS_CHROOT'],
      maxConcurrentContainers: 6,
    });
    expect(defaultCtf.plugins?.[0]?.config).toMatchObject({
      auto_submit: false,
      coordinator_poll_interval_ms: 600_000,
      max_remote_instances: 1,
      instance_cooldown_ms: 30_000,
      auto_stop_on_solve: true,
    });
    expect(defaultCtf.plugins?.[0]?.config?.per_challenge_wall_time_ms).toBeUndefined();
    expect(defaultCtf.limits).toEqual({
      maxModelAttempts: 0,
      maxToolCalls: 0,
      maxSteps: 0,
      maxTotalTokens: 0,
      subagentMaxModelAttempts: 0,
      wallTimeMs: 0,
      subagentWallTimeMs: 0,
    });
    expect(defaultCtf.plugins?.[0]?.tools?.allowedTools).toEqual(
      expect.arrayContaining(['ctf_board_register', 'ctf_platform_instance', 'ctf_platform_submit']),
    );

    const overrideCatalog = parseProviderToml(`
version = 1
default_profile = "fixture/fixed"

[providers.fixture]
base_url = "http://127.0.0.1:1"
credential_ref = "env:SATURN_MODE_TEST_KEY"
models = ["fixed"]

[modes."ctf@1"]
auto_submit = true
coordinator_poll_interval_ms = 45000
board_token = "ctf-secret-board-token"
board_public_host = "board.ctf.local:8443"
max_remote_instances = 3
instance_cooldown_ms = 5000
auto_stop_on_solve = false
per_challenge_wall_time_ms = "unlimited"
worker_soft_checkpoint_ms = "unlimited"

[modes."ctf@1".sandbox]
image = "saturn-sandbox:latest"
network = "bridge"
`);
    const { activeMode: overriddenCtf } = resolveActiveMode(overrideCatalog, 'ctf@1');
    expect(overriddenCtf.team).toEqual({
      maxDepth: 2,
      maxActiveDepth1: 3,
      maxConcurrency: 5,
      asyncCoordinator: true,
      coordinatorPollIntervalMs: 45000,
      workerSoftCheckpointMs: 0,
    });
    expect(overriddenCtf.plugins?.[0]?.config).toMatchObject({
      auto_submit: true,
      coordinator_poll_interval_ms: 45000,
      board_token: 'ctf-secret-board-token',
      board_public_host: 'board.ctf.local:8443',
      max_remote_instances: 3,
      instance_cooldown_ms: 5000,
      auto_stop_on_solve: false,
      per_challenge_wall_time_ms: 0,
    });
    expect(overriddenCtf.sandbox).toMatchObject({
      backend: 'docker',
      scope: 'per_run_and_worker',
      image: 'saturn-sandbox:latest',
      network: 'bridge',
      fallbackPolicy: 'fail_closed',
      allowTargetServices: true,
      workerAllowTargetServices: true,
      allowedTargetCapabilities: ['SYS_CHROOT'],
      maxConcurrentContainers: 6,
    });

    const invalidAutoSubmit = parseProviderToml(`
version = 1
default_profile = "fixture/fixed"

[providers.fixture]
base_url = "http://127.0.0.1:1"
credential_ref = "env:SATURN_MODE_TEST_KEY"
models = ["fixed"]

[modes."custom@1"]
auto_submit = true
`);
    expect(() => resolveActiveMode(invalidAutoSubmit)).toThrow(/CTF settings require ctf@1/);

    const ctf = await createModeHarness(
      (body) => {
        const hasSpawn = ((body.tools as { name: string }[]) ?? []).some((t) => t.name === 'spawn_team');
        if (hasSpawn && ctf.fixture.requests.length === 1) {
          return {
            response: nativeResponse([
              callItem(
                'spawn_team',
                JSON.stringify({
                  reason: 'Delegate one challenge to Depth-1 worker',
                  members: [
                    { id: 'chall-worker', parent: 'main', workSubpath: 'task_01', task: 'Solve task_01' },
                  ],
                }),
              ),
            ]),
          };
        }
        return { response: nativeResponse() };
      },
      { mode: 'ctf@1' },
    );
    try {
      await mkdir(path.join(ctf.root, 'task_01'));
      await writeFile(
        ctf.configFile!,
        formatProviderCatalog(
          parseProviderCatalog({
            version: 1,
            default_profile: 'fixture',
            workspace_tools: true,
            modes: {
              'ctf@1': {
                auto_submit: true,
                sandbox: {
                  backend: 'host',
                  scope: 'none',
                },
              },
            },
            profiles: {
              fixture: {
                provider_id: 'fixture',
                revision: '1',
                codec_version: 1,
                base_url: ctf.fixture.baseURL,
                model_id: 'fixed',
                credential_ref: 'env:SATURN_MODE_TEST_KEY',
                capabilities: { ...ctf.fixture.profile.models.fixed, streaming: false },
              },
            },
          }),
        ),
        'utf8',
      );
      await ctf.start('ctf@1');
      const { workspaceId, sessionId } = await ctf.createWorkspaceAndSession();
      const { runId } = (await ctf.send({
        type: 'run.submit',
        input: {
          workspaceId,
          sessionId,
          permissionMode: 'full',
          content: [{ type: 'text', text: 'Coordinate CTF workspace' }],
        },
      })) as { runId: RunId };
      await ctf.waitFor(runId, 'completed');

      const mainReq = ctf.fixture.requests[0]!.body;
      const mainTools = ((mainReq.tools as { name: string }[]) ?? []).map((t) => t.name);
      expect(mainTools).toEqual(
        expect.arrayContaining([
          'shell',
          'spawn_team',
          'read_file',
          'write_file',
          'edit_file',
          'start_process',
          'stop_process',
          'ctf_platform_instance',
          'ctf_platform_submit',
        ]),
      );
      expect(mainTools).not.toContain('run_readonly_command');
      expect(mainTools).not.toContain('run_process');
      expect(String(mainReq.instructions)).toContain('<ctf_coordinator_policy>');
      expect(String(mainReq.instructions)).toContain('Prioritize high-ROI challenges');
      expect(String(mainReq.instructions)).toContain('ctf_board_status({ compact: true })');
      expect(String(mainReq.instructions)).toContain('Idle / Watching');
      expect(String(mainReq.instructions)).toContain('max_remote_instances');
      expect(String(mainReq.instructions)).toContain('you MUST explicitly name that skill');
      expect(String(mainReq.instructions)).toContain('skill(action="load", skill="<name>")');
      expect(String(mainReq.instructions)).not.toContain('<ctf_worker_policy>');

      const workerReq = ctf.fixture.requests.find((req) =>
        String(req.body.instructions ?? '').includes('<ctf_worker_policy>'),
      );
      expect(workerReq).toBeDefined();
      expect(String(workerReq!.body.instructions)).toContain('Offline-first, start-last, stop-immediately');
      expect(String(workerReq!.body.instructions)).toContain('MANDATORY domain skill loading');
      expect(String(workerReq!.body.instructions)).toContain('skill(action="load", skill="<name>")');
      expect(String(workerReq!.body.instructions)).toContain('team_notify_parent');
      expect(String(workerReq!.body.instructions)).toContain('REMOTE_QUOTA_EXCEEDED');
      expect(String(workerReq!.body.instructions)).toContain('INSTANCE_COOLDOWN');
      expect(String(workerReq!.body.instructions)).not.toContain('<ctf_coordinator_policy>');
    } finally {
      await ctf.close();
    }
  }, 30000);

  it('redacts ctf@1 board_token from exported JSONL and refuses board_token on non-ctf@1 modes', async () => {
    const invalidBoardToken = parseProviderToml(`
version = 1
default_profile = "fixture/fixed"

[providers.fixture]
base_url = "http://127.0.0.1:1"
credential_ref = "env:SATURN_MODE_TEST_KEY"
models = ["fixed"]

[modes."custom@1"]
board_token = "should-not-pass"
`);
    expect(() => resolveActiveMode(invalidBoardToken)).toThrow(/CTF settings require ctf@1/);

    const token = 'super-secret-board-token-xyz';
    const ctf = await createModeHarness(() => ({ response: nativeResponse([textItem(`echo ${token}`)]) }), {
      mode: 'ctf@1',
    });
    try {
      await writeFile(
        ctf.configFile!,
        formatProviderCatalog(
          parseProviderCatalog({
            version: 1,
            default_profile: 'fixture',
            workspace_tools: true,
            modes: {
              'ctf@1': {
                board_token: token,
                sandbox: { backend: 'host', scope: 'none' },
              },
            },
            profiles: {
              fixture: {
                provider_id: 'fixture',
                revision: '1',
                codec_version: 1,
                base_url: ctf.fixture.baseURL,
                model_id: 'fixed',
                credential_ref: 'env:SATURN_MODE_TEST_KEY',
                capabilities: { ...ctf.fixture.profile.models.fixed, streaming: false },
              },
            },
          }),
        ),
        'utf8',
      );
      await ctf.start('ctf@1');
      const { workspaceId, sessionId } = await ctf.createWorkspaceAndSession();
      const { runId } = (await ctf.send({
        type: 'run.submit',
        input: {
          workspaceId,
          sessionId,
          permissionMode: 'full',
          content: [{ type: 'text', text: 'Run with board token' }],
        },
      })) as { runId: RunId };
      await ctf.waitFor(runId, 'completed');

      const outPath = path.join(ctf.root, 'export.jsonl');
      await exportSessionToJsonl({
        workdir: ctf.root,
        sessionId,
        outputPath: outPath,
        sendCommand: async <T>(command: unknown) => (await ctf.send(command as HostCommand)) as T,
      });
      const exported = await readFile(outPath, 'utf8');
      expect(exported).not.toContain(token);
      expect(exported).toContain('[REDACTED]');
    } finally {
      await ctf.close();
    }
  }, 30000);

  it('freezes mode budget overrides, global defaults, and built-in fallbacks in the submitted Run', async () => {
    const f = await createModeHarness(() => ({ response: nativeResponse() }), { mode: 'ctf' });
    try {
      const config = await readFile(f.configFile!, 'utf8');
      await writeFile(
        f.configFile!,
        `${config}
[run_defaults]
max_model_attempts = 30
max_tool_calls = 50
max_steps = 60
wall_time_ms = 60000
subagent_max_model_attempts = 10
subagent_wall_time_ms = 120000
tool_timeout_ms = 5000

[modes."ctf@1".sandbox]
backend = "host"
scope = "none"

[modes."ctf@1".limits]
max_model_attempts = 7
max_steps = "unlimited"
wall_time_ms = "unlimited"
subagent_max_model_attempts = 0
`,
        'utf8',
      );
      await f.start();
      const { workspaceId, sessionId } = await f.createWorkspaceAndSession();
      const { runId } = (await f.send({
        type: 'run.submit',
        input: {
          workspaceId,
          sessionId,
          permissionMode: 'full',
          content: [{ type: 'text', text: 'Inspect the frozen budget' }],
        },
      })) as { runId: RunId };
      const { config: frozen } = await f.store.environmentReader.load(runId);
      expect(frozen).toMatchObject({
        modeRef: 'ctf@1',
        limits: {
          maxModelAttempts: 7,
          maxToolCalls: 50,
          maxSteps: 0,
          maxTotalTokens: 0,
          subagentMaxModelAttempts: 0,
          subagentWallTimeMs: 120000,
          toolTimeoutMs: 5000,
        },
      });
      expect(frozen.limits).not.toHaveProperty('wallTimeMs');
      await f.waitFor(runId, 'completed');
    } finally {
      await f.close();
    }
  });

  it('rejects a mode budget above the hard maximum on submission before writing a Run', async () => {
    const f = await createModeHarness(() => ({ response: nativeResponse() }), { mode: 'review' });
    try {
      const config = await readFile(f.configFile!, 'utf8');
      await writeFile(
        f.configFile!,
        `${config}\n[modes."review@1".limits]\nmax_model_attempts = ${hardLimits.maxModelAttempts + 1}\n`,
        'utf8',
      );
      await f.start();
      const { workspaceId, sessionId } = await f.createWorkspaceAndSession();
      const before = await f.store.head();
      await expect(
        f.send({
          type: 'run.submit',
          input: {
            workspaceId,
            sessionId,
            content: [{ type: 'text', text: 'Inspect this budget' }],
          },
        }),
      ).rejects.toMatchObject({ code: 'INVALID_CONFIG', message: 'Run limits exceed hard maximum' });
      expect(await f.store.head()).toBe(before);
      expect(f.fixture.requests).toEqual([]);
    } finally {
      await f.close();
    }
  });

  it('removes default turn/duration/token caps for Coordinator, Depth-1 Worker, and Depth-2 Helper in ctf@1 while honoring explicit user overrides and preserving non-CTF limits', async () => {
    // 1) Unlimited Coordinator + Depth-1 Worker + Depth-2 Helper (>25 attempts without truncation)
    let depth1Attempts = 0;
    let depth2Attempts = 0;
    const unlimitedCtf = await createModeHarness(
      (body) => {
        const input = (body.input as { type?: string; call_id?: string }[]) ?? [];
        const joined = JSON.stringify(input);
        const firstUser = JSON.stringify(input[0] ?? '');

        if (firstUser.includes('DEPTH2_LONG_ANALYSIS')) {
          depth2Attempts += 1;
          if (depth2Attempts <= 26) {
            return {
              response: nativeResponse([callItem('list_dir', '{"path":"."}', `d2-list-${depth2Attempts}`)]),
            };
          }
          return { response: nativeResponse([textItem('DEPTH2_UNLIMITED_DONE')]) };
        }

        if (firstUser.includes('DEPTH1_LONG_SOLVE')) {
          depth1Attempts += 1;
          if (joined.includes('DEPTH2_UNLIMITED_DONE')) {
            return { response: nativeResponse([textItem('DEPTH1_WITH_HELPER_DONE')]) };
          }
          // Helpers can finish before the parent gets its next model turn.
          if (depth1Attempts <= 27) {
            return {
              response: nativeResponse([callItem('list_dir', '{"path":"."}', `d1-list-${depth1Attempts}`)]),
            };
          }
          if (depth1Attempts === 28) {
            return {
              response: nativeResponse([
                callItem(
                  'spawn_team',
                  JSON.stringify({
                    reason: 'Delegate deep sub-module analysis to Depth-2 helper',
                    members: [
                      {
                        id: 'helper-1',
                        parent: 'worker-1',
                        workSubpath: 'task_01/sub',
                        task: 'DEPTH2_LONG_ANALYSIS',
                      },
                    ],
                  }),
                  'd1-spawn-helper',
                ),
              ]),
            };
          }
          return { response: nativeResponse([textItem('DEPTH1_WAITING_HELPER')]) };
        }

        if (joined.includes('DEPTH1_WITH_HELPER_DONE')) {
          return { response: nativeResponse([textItem('COORDINATOR_ALL_DONE')]) };
        }
        if (input.some((item) => item.type === 'function_call_output' && item.call_id === 'main-spawn-d1')) {
          return { response: nativeResponse([textItem('Coordinator waiting for worker-1')]) };
        }
        return {
          response: nativeResponse([
            callItem(
              'spawn_team',
              JSON.stringify({
                reason: 'Spawn Depth-1 challenge worker',
                members: [
                  { id: 'worker-1', parent: 'main', workSubpath: 'task_01', task: 'DEPTH1_LONG_SOLVE' },
                ],
              }),
              'main-spawn-d1',
            ),
          ]),
        };
      },
      { mode: 'ctf@1' },
    );
    try {
      await mkdir(path.join(unlimitedCtf.root, 'task_01', 'sub'), { recursive: true });
      await writeFile(
        unlimitedCtf.configFile!,
        formatProviderCatalog(
          parseProviderCatalog({
            version: 1,
            default_profile: 'fixture',
            workspace_tools: true,
            modes: {
              'ctf@1': {
                sandbox: { backend: 'host', scope: 'none' },
              },
            },
            profiles: {
              fixture: {
                provider_id: 'fixture',
                revision: '1',
                codec_version: 1,
                base_url: unlimitedCtf.fixture.baseURL,
                model_id: 'fixed',
                credential_ref: 'env:SATURN_MODE_TEST_KEY',
                capabilities: { ...unlimitedCtf.fixture.profile.models.fixed, streaming: false },
              },
            },
          }),
        ),
        'utf8',
      );
      await unlimitedCtf.start('ctf@1');
      const { workspaceId, sessionId } = await unlimitedCtf.createWorkspaceAndSession();
      const { runId } = (await unlimitedCtf.send({
        type: 'run.submit',
        input: {
          workspaceId,
          sessionId,
          permissionMode: 'full',
          content: [{ type: 'text', text: 'Solve long CTF challenge' }],
        },
      })) as { runId: RunId };
      await expect
        .poll(async () => (await unlimitedCtf.store.stateReader.run(runId)).status, { timeout: 25000 })
        .toBe('completed');

      expect(depth1Attempts).toBe(29);
      expect(depth2Attempts).toBe(27);

      const envMain = await unlimitedCtf.store.environmentReader.load(runId);
      expect(envMain.config.limits).toMatchObject({
        maxModelAttempts: 0,
        maxToolCalls: 0,
        maxSteps: 0,
        maxTotalTokens: 0,
        subagentMaxModelAttempts: 0,
        subagentWallTimeMs: 0,
      });
      expect(envMain.config.limits.wallTimeMs).toBeUndefined();
      // Safety guardrails remain intact
      expect(envMain.config.limits.modelTimeoutMs).toBeGreaterThan(0);
      expect(envMain.config.limits.toolTimeoutMs).toBeGreaterThan(0);
      expect(envMain.config.limits.shellTimeoutMs).toBeGreaterThan(0);

      const team = await unlimitedCtf.store.stateReader.team?.(runId);
      const worker1 = team!.members.find((m) => m.id === 'worker-1')!;
      const helper1 = team!.members.find((m) => m.id === 'helper-1')!;
      expect(worker1.status).toBe('completed');
      expect(helper1.status).toBe('completed');
      expect((await unlimitedCtf.store.stateReader.turn(worker1.turnId!)).deadlineAt).toBeUndefined();
      expect((await unlimitedCtf.store.stateReader.turn(helper1.turnId!)).deadlineAt).toBeUndefined();
    } finally {
      await unlimitedCtf.close();
    }

    // 2) Explicit user config.toml overrides still cap ctf@1, and default@1 keeps non-CTF defaults
    const cappedCtf = await createModeHarness(
      (body) => {
        const input = (body.input as { type?: string; call_id?: string }[]) ?? [];
        const firstUser = JSON.stringify(input[0] ?? '');
        if (firstUser.includes('CAPPED_WORKER_TASK')) {
          return { response: nativeResponse([callItem('ctf_query_ledger', '{}', 'capped-q')]) };
        }
        if (input.some((item) => item.type === 'function_call_output' && item.call_id === 'main-spawn-cap')) {
          return { response: nativeResponse([textItem('Main done after capped worker')]) };
        }
        return {
          response: nativeResponse([
            callItem(
              'spawn_team',
              JSON.stringify({
                reason: 'Test explicit user cap override in ctf@1',
                members: [
                  { id: 'w-cap', parent: 'main', workSubpath: 'task_01', task: 'CAPPED_WORKER_TASK' },
                ],
              }),
              'main-spawn-cap',
            ),
          ]),
        };
      },
      { mode: 'ctf@1' },
    );
    try {
      await mkdir(path.join(cappedCtf.root, 'task_01'));
      await writeFile(
        cappedCtf.configFile!,
        formatProviderCatalog(
          parseProviderCatalog({
            version: 1,
            default_profile: 'fixture',
            workspace_tools: true,
            run_defaults: {
              subagent_max_model_attempts: 2,
              subagent_wall_time_ms: 60000,
            },
            modes: {
              'ctf@1': {
                sandbox: { backend: 'host', scope: 'none' },
              },
            },
            profiles: {
              fixture: {
                provider_id: 'fixture',
                revision: '1',
                codec_version: 1,
                base_url: cappedCtf.fixture.baseURL,
                model_id: 'fixed',
                credential_ref: 'env:SATURN_MODE_TEST_KEY',
                capabilities: { ...cappedCtf.fixture.profile.models.fixed, streaming: false },
              },
            },
          }),
        ),
        'utf8',
      );
      await cappedCtf.start('ctf@1');
      const { workspaceId, sessionId } = await cappedCtf.createWorkspaceAndSession();
      const { runId } = (await cappedCtf.send({
        type: 'run.submit',
        input: {
          workspaceId,
          sessionId,
          permissionMode: 'full',
          content: [{ type: 'text', text: 'Run with explicit subagent cap' }],
        },
      })) as { runId: RunId };
      await cappedCtf.waitFor(runId, 'completed');
      const team = await cappedCtf.store.stateReader.team?.(runId);
      const worker = team!.members.find((m) => m.id === 'w-cap')!;
      expect(worker.status).toBe('interrupted');
      expect((await cappedCtf.store.stateReader.turn(worker.turnId!)).deadlineAt).toBeDefined();
    } finally {
      await cappedCtf.close();
    }

    // 3) Non-CTF default@1 retains default subagent limits (25 attempts, 900_000ms)
    const normalMode = await createModeHarness(() => ({ response: nativeResponse() }), { mode: 'default@1' });
    try {
      await normalMode.start('default@1');
      const { workspaceId, sessionId } = await normalMode.createWorkspaceAndSession();
      const { runId } = (await normalMode.send({
        type: 'run.submit',
        input: {
          workspaceId,
          sessionId,
          permissionMode: 'full',
          content: [{ type: 'text', text: 'Normal run' }],
        },
      })) as { runId: RunId };
      await normalMode.waitFor(runId, 'completed');
      const env = await normalMode.store.environmentReader.load(runId);
      expect(env.config.limits.subagentMaxModelAttempts).toBe(25);
      expect(env.config.limits.subagentWallTimeMs).toBe(900_000);
    } finally {
      await normalMode.close();
    }
  }, 45000);

  it('auto-starts ctf@1 WebUI on host boot, rejects omitted workSubpath, isolates worker snapshots, and inherits workSubpath at Depth 2', async () => {
    const startedContainers: Array<{ memberId: string; workDirHost: string }> = [];
    const mockRunner: ContainerRunner = {
      checkRuntime: async () => ({ ok: true }),
      hasImage: async () => true,
      listManagedContainers: async () => [],
      listManagedNetworks: async () => [],
      createInternalNetwork: async () => {},
      connectNetwork: async () => {},
      disconnectNetwork: async () => {},
      removeNetwork: async () => {},
      startContainer: async (spec) => {
        startedContainers.push({ memberId: spec.memberId, workDirHost: spec.workDirHost });
        return { containerId: `cid-${startedContainers.length}-${spec.memberId}` };
      },
      startTargetContainer: async (spec) => ({ containerId: `target-${spec.targetName}` }),
      inspectContainerState: async () => ({ exists: true, running: true, status: 'running' }),
      getContainerLogs: async () => ({ logs: '', truncated: false }),
      execInContainer: async () => ({ launched: true, exitCode: 0, signal: null }),
      execCaptureBuffer: async (_cid, cmd) =>
        cmd[0] === '/usr/local/bin/saturn-sandbox-probe'
          ? { exitCode: 0, stdout: Buffer.from('{"os":"Linux"}'), stderr: Buffer.alloc(0), truncated: false }
          : { exitCode: 1, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), truncated: false },
      spawnExec: (() => {}) as unknown as ContainerRunner['spawnExec'],
      removeContainer: async () => {},
      buildExecProcessInput: (cid, wd, inp) => ({
        program: 'docker',
        args: ['exec', '-w', wd, cid, inp.program, ...inp.args],
        cwd: process.cwd(),
      }),
    };

    let mainStep = 0;
    let workerStep = 0;
    const harness = await createModeHarness(
      (body) => {
        const input = (body.input as { type?: string; call_id?: string; output?: string }[]) ?? [];
        const firstUser = JSON.stringify(input[0] ?? '');

        if (firstUser.includes('HELPER_SUBTASK_01')) {
          if (
            !input.some((item) => item.type === 'function_call_output' && item.call_id === 'helper-status')
          ) {
            return {
              response: nativeResponse([
                callItem('ctf_board_status', '{}', 'helper-status'),
                callItem('ctf_query_ledger', '{}', 'helper-ledger'),
              ]),
            };
          }
          return { response: nativeResponse([textItem('Helper verified task_01')]) };
        }

        if (firstUser.includes('WORKER_SOLVE_TASK_01')) {
          workerStep += 1;
          if (workerStep === 1) {
            return {
              response: nativeResponse([
                callItem('ctf_board_status', '{}', 'worker-status'),
                callItem('ctf_query_ledger', '{}', 'worker-ledger'),
                callItem(
                  'spawn_team',
                  JSON.stringify({
                    reason: 'Delegate helper without parent or workSubpath',
                    members: [{ id: 'h1', task: 'HELPER_SUBTASK_01' }],
                  }),
                  'worker-subspawn',
                ),
              ]),
            };
          }
          return { response: nativeResponse([textItem('Worker completed task_01')]) };
        }

        mainStep += 1;
        if (mainStep === 1) {
          return { response: nativeResponse([callItem('ctf_scan_workspace', '{}', 'scan-1')]) };
        }
        if (mainStep === 2) {
          return {
            response: nativeResponse([
              callItem(
                'spawn_team',
                JSON.stringify({
                  reason: 'Attempt spawn without workSubpath',
                  members: [{ id: 'w1', parent: 'coordinator', task: 'WORKER_SOLVE_TASK_01' }],
                }),
                'bad-spawn',
              ),
            ]),
          };
        }
        if (mainStep === 3) {
          const badOutput = input.find(
            (item) => item.type === 'function_call_output' && item.call_id === 'bad-spawn',
          );
          expect(badOutput?.output).toContain('INVALID_TEAM_CONFIG');
          return {
            response: nativeResponse([
              callItem(
                'spawn_team',
                JSON.stringify({
                  reason: 'Retry spawn with omitted parent and bound workSubpath',
                  members: [{ id: 'w1', task: 'WORKER_SOLVE_TASK_01', workSubpath: 'task_01' }],
                }),
                'good-spawn',
              ),
            ]),
          };
        }
        return { response: nativeResponse([textItem('All ctf challenges orchestrated cleanly')]) };
      },
      { mode: 'ctf@1', sandboxRunner: mockRunner },
    );

    try {
      await mkdir(path.join(harness.root, 'task_01'), { recursive: true });
      await mkdir(path.join(harness.root, 'task_02'), { recursive: true });
      await writeFile(path.join(harness.root, 'task_01', 'chal_01.txt'), 'chal 1 payload', 'utf8');
      await writeFile(path.join(harness.root, 'task_02', 'secret_02.txt'), 'chal 2 secret', 'utf8');

      await harness.start('ctf@1');
      const boardUrl = (harness.host!.status as { boardUrl?: string }).boardUrl;
      expect(boardUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      expect((await fetch(boardUrl! + '/api/board')).status).toBe(200);

      const { workspaceId, sessionId } = await harness.createWorkspaceAndSession();
      const { runId } = (await harness.send({
        type: 'run.submit',
        input: {
          workspaceId,
          sessionId,
          permissionMode: 'full',
          content: [{ type: 'text', text: 'Solve task_01' }],
        },
      })) as { runId: RunId };
      await harness.waitFor(runId, 'completed');

      const workerStart = startedContainers.find((entry) => entry.memberId === 'w1');
      const helperStart = startedContainers.find((entry) => entry.memberId === 'h1');
      expect(workerStart).toBeDefined();
      expect(helperStart).toBeDefined();
      await expect(access(path.join(workerStart!.workDirHost, 'chal_01.txt'))).resolves.toBeUndefined();
      await expect(access(path.join(workerStart!.workDirHost, 'secret_02.txt'))).rejects.toThrow();
      await expect(access(path.join(helperStart!.workDirHost, 'chal_01.txt'))).resolves.toBeUndefined();
      await expect(access(path.join(helperStart!.workDirHost, 'secret_02.txt'))).rejects.toThrow();

      const allReqText = JSON.stringify(harness.fixture.requests);
      expect(allReqText).toContain('Bound workSubpath: task_01');
      expect(allReqText).toContain('do NOT access /workspace/task_01');
      expect(allReqText).not.toContain('CHALLENGE_SCOPE_REQUIRED');
    } finally {
      await harness.close();
    }
  }, 45000);

  it('syncMainWorkspaceSubpaths mirrors newly synced challenge directories into active main sandbox without clobbering existing files and degrades cleanly on disk budget', async () => {
    const dir = await mkdtemp(path.resolve('.tmp/sandbox-main-sync-'));
    const workDirs = new Map<string, string>();
    const mockRunner: ContainerRunner = {
      checkRuntime: async () => ({ ok: true }),
      hasImage: async () => true,
      listManagedContainers: async () => [],
      listManagedNetworks: async () => [],
      createInternalNetwork: async () => {},
      connectNetwork: async () => {},
      disconnectNetwork: async () => {},
      removeNetwork: async () => {},
      startContainer: async (spec) => {
        workDirs.set(spec.memberId, spec.workDirHost);
        return { containerId: `cid-${spec.memberId}` };
      },
      startTargetContainer: async (spec) => ({ containerId: `target-${spec.targetName}` }),
      inspectContainerState: async () => ({ exists: true, running: true, status: 'running' }),
      getContainerLogs: async () => ({ logs: '', truncated: false }),
      execInContainer: async () => ({ launched: true, exitCode: 0, signal: null }),
      execCaptureBuffer: async () => ({
        exitCode: 0,
        stdout: Buffer.from('{}'),
        stderr: Buffer.alloc(0),
        truncated: false,
      }),
      spawnExec: (() => {}) as unknown as ContainerRunner['spawnExec'],
      removeContainer: async () => {},
      buildExecProcessInput: (cid, wd, inp) => ({
        program: 'docker',
        args: ['exec', '-w', wd, cid, inp.program, ...inp.args],
        cwd: process.cwd(),
      }),
    };

    const { activeMode: baseCtf } = resolveActiveMode(undefined, 'ctf@1');
    const mode = {
      ...baseCtf,
      sandbox: {
        ...baseCtf.sandbox!,
        resources: { ...baseCtf.sandbox!.resources!, diskSoftLimitMb: 1 },
      },
    };
    const manager = createSandboxManager({
      root: dir,
      mode,
      logger: { info: () => {}, error: () => {} },
      runner: mockRunner,
    });

    try {
      await writeFile(path.join(dir, 'probe.txt'), 'keep me', 'utf8');
      await manager.activate();
      const runId = 'run-sync-1' as RunId;
      const mainSession = 'main-sess-1' as AgentSessionId;
      await manager.ensureMainSandbox(runId, mainSession);
      const mainWorkDir = workDirs.get('main')!;
      expect(await readFile(path.join(mainWorkDir, 'probe.txt'), 'utf8')).toBe('keep me');

      // Simulate ctf_platform_sync writing challenge dirs on the Host after main container started
      await mkdir(path.join(dir, 'ctfplus-1', 'attachments'), { recursive: true });
      await writeFile(path.join(dir, 'ctfplus-1', 'platform-description.md'), 'Solve chal 1', 'utf8');
      await writeFile(path.join(dir, 'ctfplus-1', 'attachments', 'chal.bin'), 'binary-payload', 'utf8');

      const firstSync = await manager.syncMainWorkspaceSubpaths(runId, ['ctfplus-1']);
      expect(firstSync).toEqual({ synced: ['ctfplus-1'], skipped: [], partial: false });
      expect(await readFile(path.join(mainWorkDir, 'probe.txt'), 'utf8')).toBe('keep me');
      expect(await readFile(path.join(mainWorkDir, 'ctfplus-1', 'platform-description.md'), 'utf8')).toBe(
        'Solve chal 1',
      );
      expect(await readFile(path.join(mainWorkDir, 'ctfplus-1', 'attachments', 'chal.bin'), 'utf8')).toBe(
        'binary-payload',
      );

      // Re-syncing refreshes modified files cleanly
      await writeFile(path.join(dir, 'ctfplus-1', 'platform-description.md'), 'Updated desc', 'utf8');
      await manager.syncMainWorkspaceSubpaths(runId, ['ctfplus-1']);
      expect(await readFile(path.join(mainWorkDir, 'ctfplus-1', 'platform-description.md'), 'utf8')).toBe(
        'Updated desc',
      );

      // Disk budget exceeded -> skips large binary attachment while still copying small .md description
      await mkdir(path.join(dir, 'ctfplus-2', 'attachments'), { recursive: true });
      await writeFile(path.join(dir, 'ctfplus-2', 'platform-description.md'), 'Big challenge desc', 'utf8');
      await writeFile(path.join(dir, 'ctfplus-2', 'attachments', 'huge.bin'), Buffer.alloc(920 * 1024, 0x41));
      const partialSync = await manager.syncMainWorkspaceSubpaths(runId, ['ctfplus-2']);
      expect(partialSync).toEqual({ synced: ['ctfplus-2'], skipped: ['ctfplus-2'], partial: true });
      expect(await readFile(path.join(mainWorkDir, 'ctfplus-2', 'platform-description.md'), 'utf8')).toBe(
        'Big challenge desc',
      );
      await expect(access(path.join(mainWorkDir, 'ctfplus-2', 'attachments', 'huge.bin'))).rejects.toThrow();

      // Rejects traversal subpath
      await expect(manager.syncMainWorkspaceSubpaths(runId, ['../escape'])).rejects.toMatchObject({
        code: 'SANDBOX_CONFIG_INVALID',
      });
    } finally {
      await manager.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  }, 20000);

  it('enforces ctf@1 max_active_challenges slot limit during live coordinator spawn_team calls', async () => {
    let rejectedOutput: string | undefined;
    const ctf = await createModeHarness(
      (body) => {
        const input = body.input as { type?: string; call_id?: string; output?: string }[];
        const firstText = JSON.stringify(input[0] ?? '');
        if (firstText.includes('SOLVE CHAL')) return { response: nativeResponse([textItem('SOLVER DONE')]) };
        const joined = JSON.stringify(input);
        const okOutput = input.find(
          (item) => item.type === 'function_call_output' && item.call_id === 'ctf-ok-slot',
        );
        if (okOutput) {
          const text = joined.includes('All team workers have completed')
            ? 'ALL_CHALLENGES_FINISHED'
            : 'DISPATCHED_2_WORKERS';
          return { response: nativeResponse([textItem(text)]) };
        }
        const overOutput = input.find(
          (item) => item.type === 'function_call_output' && item.call_id === 'ctf-over-slot',
        );
        if (overOutput) {
          rejectedOutput = overOutput.output;
          return {
            response: nativeResponse([
              callItem(
                'spawn_team',
                JSON.stringify({
                  reason: 'Dispatch within max_active_challenges = 2',
                  members: [
                    { id: 'c1', workSubpath: 'task_01', task: 'SOLVE CHAL 1' },
                    { id: 'c2', workSubpath: 'task_02', task: 'SOLVE CHAL 2' },
                  ],
                }),
                'ctf-ok-slot',
              ),
            ]),
          };
        }
        if (ctf.fixture.requests.length === 1) {
          return {
            response: nativeResponse([
              callItem(
                'spawn_team',
                JSON.stringify({
                  reason: 'Attempt 3 workers when limit is 2',
                  members: [
                    { id: 'c1', workSubpath: 'task_01', task: 'SOLVE CHAL 1' },
                    { id: 'c2', workSubpath: 'task_02', task: 'SOLVE CHAL 2' },
                    { id: 'c3', workSubpath: 'task_03', task: 'SOLVE CHAL 3' },
                  ],
                }),
                'ctf-over-slot',
              ),
            ]),
          };
        }
        return { response: nativeResponse([textItem('ALL_CHALLENGES_FINISHED')]) };
      },
      { mode: 'ctf@1' },
    );

    try {
      await mkdir(path.join(ctf.root, 'task_01'), { recursive: true });
      await mkdir(path.join(ctf.root, 'task_02'), { recursive: true });
      await mkdir(path.join(ctf.root, 'task_03'), { recursive: true });
      await writeFile(
        ctf.configFile!,
        formatProviderCatalog(
          parseProviderCatalog({
            version: 1,
            default_profile: 'fixture',
            workspace_tools: true,
            modes: {
              'ctf@1': {
                max_active_challenges: 2,
                sandbox: { backend: 'host', scope: 'none' },
              },
            },
            profiles: {
              fixture: {
                provider_id: 'fixture',
                revision: '1',
                codec_version: 1,
                base_url: ctf.fixture.baseURL,
                model_id: 'fixed',
                credential_ref: 'env:SATURN_MODE_TEST_KEY',
                capabilities: { ...ctf.fixture.profile.models.fixed, streaming: false },
              },
            },
          }),
        ),
        'utf8',
      );
      await ctf.start('ctf@1');
      const { workspaceId, sessionId } = await ctf.createWorkspaceAndSession();
      const { runId } = (await ctf.send({
        type: 'run.submit',
        input: {
          workspaceId,
          sessionId,
          permissionMode: 'full',
          content: [{ type: 'text', text: 'Solve Pwn challenges within max_active_challenges' }],
        },
      })) as { runId: RunId };
      await ctf.waitFor(runId, 'completed');

      expect(rejectedOutput).toContain('INVALID_TEAM_CONFIG');
      expect(rejectedOutput).toContain('max_active_challenges');
      const details = await ctf.store.runDetails(runId);
      const okTool = details.tools.find((entry) => entry.call.providerCallId === 'ctf-ok-slot');
      expect(okTool?.result?.outcome).toMatchObject({
        status: 'success',
        data: { kind: 'spawn_team' },
      });
      const okSerialized = JSON.stringify(okTool?.result?.outcome);
      expect(okSerialized).toContain('Team spawn recorded with 2 worker(s)');
      expect(okSerialized).toContain('"kind":"spawn_team"');
      const team = await ctf.store.stateReader.team?.(runId);
      expect(team?.members.filter((m) => m.parent === 'main').map((m) => m.id)).toEqual(['c1', 'c2']);
    } finally {
      await ctf.close();
    }
  }, 30000);
});

async function configureLiveModes(f: Awaited<ReturnType<typeof createModeHarness>>, teamTools = false) {
  const lifecycle = path.join(f.root, 'mode-lifecycle.log');
  const config = await readFile(f.configFile!, 'utf8');
  const modes = [
    { name: 'alpha', steps: 14, tools: ['read_file'], denies: ['list_dir'] },
    { name: 'beta', steps: teamTools ? 12 : 7, tools: ['list_dir'], denies: ['read_file'] },
    { name: 'broken', steps: 9, tools: [], denies: [] },
  ];
  for (const { name } of modes) {
    await writeFile(
      path.join(f.home, name + '.mjs'),
      `import { appendFile } from 'node:fs/promises';
export default {
  id: 'mode-${name}', version: '1.0.0', apiVersion: 1, kind: 'saturn-registrar',
  async setup(api) {
    const record = (text) => appendFile(${JSON.stringify(lifecycle)}, text + '\\n');
    await record('${name}:start');
    api.onDispose(() => record('${name}:stop'));
    api.registerTool({
      name: '${name}_lookup', version: '1', description: 'Read a fixture value',
      source: { kind: 'plugin', sourceId: 'mode-${name}' },
      inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
      effects: 'read', supportsIdempotencyKey: true, supportsReconcile: false,
      concurrency: 'parallel', timeoutMs: 1000,
    }, { async invoke() {
      return { effect: 'none', outcome: { status: 'success',
        content: [{ type: 'text', text: '${name} result: ' + '📚'.repeat(${teamTools ? 2 : 3000}) + ' ${name}-result-tail' }] } };
    } });
    api.registerContextProvider({
      id: '${name}-context', version: '1', phase: 'extensions', priority: 25, timeoutMs: 1000,
      required: true,
      async collect() {
        return {
          providerId: '${name}-context', version: '1', background: [], tools: [], relevantTurnIds: [],
          prompt: [{ id: '${name}-context', source: 'fixture', priority: 25,
            authority: 'configured_instruction', required: true, text: 'PLUGIN_${name.toUpperCase()}' }],
        };
      },
    });
    ${name === 'broken' ? "throw new Error('fixture startup failure');" : ''}
  },
};`,
    );
  }
  await writeFile(
    f.configFile!,
    config +
      modes
        .map(
          ({ name, steps, tools, denies }) => `
[modes."${name}@1"]
display_name = "${name}"
instructions = "PROMPT_${name.toUpperCase()}"
[modes."${name}@1".tools]
workspace_tools = true
process_manager = false
builtin_agent_tools = ${teamTools && name === 'alpha'}
permission_mode = "full"
allowed_tools = ${JSON.stringify([...tools, name + '_lookup', ...(teamTools && name === 'alpha' ? ['spawn_team', 'team_stop_member'] : [])])}
denied_tools = ${JSON.stringify(denies)}
[modes."${name}@1".limits]
max_steps = ${steps}
[modes."${name}@1".plugins.mode-${name}]
entry = "./${name}.mjs"
allowed_tools = ["${name}_lookup"]
read_only_tools = ["${name}_lookup"]
`,
        )
        .join('\n'),
  );
  return () => readFile(lifecycle, 'utf8').then((value) => value.trim().split('\n'));
}

it.each([
  { requested: undefined, expected: 2 },
  { requested: 1, expected: 1 },
  { requested: 8, expected: 3 },
])('uses concurrency $expected for a Mode team request of $requested', async ({ requested, expected }) => {
  const workers = ['one', 'two', 'three'].map((id) => ({ id, parent: 'main', task: 'worker-' + id }));
  let dispatched = false;
  const f = await createModeHarness(
    async (body) => {
      const first = JSON.stringify((body.input as unknown[])[0]);
      if (first.includes('worker-')) return { response: nativeResponse() };
      if (dispatched) return { response: nativeResponse() };
      dispatched = true;
      return {
        response: nativeResponse([
          callItem(
            'spawn_team',
            JSON.stringify({
              reason: 'Verify scheduler settings',
              members: workers,
              ...(requested === undefined ? {} : { concurrency: requested }),
            }),
          ),
        ]),
      };
    },
    { mode: 'bounded' },
  );
  try {
    await writeFile(
      f.configFile!,
      (await readFile(f.configFile!, 'utf8')) +
        `
[modes."bounded@1".team]
async_coordinator = true
max_depth = 1
default_concurrency = 2
max_concurrency = 3
max_active_depth1 = 3
worker_soft_checkpoint_ms = 13500
`,
    );
    await f.start();
    const target = await f.createWorkspaceAndSession();
    const { runId } = await submitModeTurn(f, target, 'Run worker checks');
    await f.waitFor(runId, 'completed');
    const team = await f.store.stateReader.team!(runId);
    expect(team?.concurrency).toBe(expected);
    expect(team?.tasks).toHaveLength(3);
    for (const worker of team!.members.filter(({ parent }) => parent !== null)) {
      expect((await f.store.environmentReader.load(runId, worker.agentSessionId)).config).toMatchObject({
        workerSoftCheckpointMs: 13500,
        teamMaxActiveDepth1: 3,
      });
    }
  } finally {
    await f.close();
  }
});

it('rejects depth two in both submitted teams and spawn_team when Mode max_depth is one', async () => {
  const members = [
    { id: 'one', parent: 'main', task: 'First level' },
    { id: 'two', parent: 'one', task: 'Second level' },
  ];
  const f = await createModeHarness(
    async (_, index) => ({
      response:
        index === 0
          ? nativeResponse([callItem('spawn_team', JSON.stringify({ reason: 'Try two levels', members }))])
          : nativeResponse(),
    }),
    { mode: 'shallow' },
  );
  try {
    await writeFile(
      f.configFile!,
      (await readFile(f.configFile!, 'utf8')) +
        `
[modes."shallow@1".team]
max_depth = 1
`,
    );
    await f.start();
    const target = await f.createWorkspaceAndSession();
    await expect(
      f.send({
        type: 'run.submit',
        input: { ...target, content: [{ type: 'text', text: 'Prebuilt' }], config: { team: { members } } },
      }),
    ).rejects.toMatchObject({
      code: 'INVALID_TEAM_CONFIG',
      message: expect.stringContaining('exceeds depth 1'),
    });
    const { runId } = await submitModeTurn(f, target, 'Dynamic dispatch');
    await f.waitFor(runId, 'completed');
    const { tools } = await f.store.runDetails(runId);
    expect(tools[0]?.result?.outcome).toMatchObject({
      status: 'error',
      error: { code: 'INVALID_TEAM_CONFIG', message: expect.stringContaining('exceeds depth 1') },
    });
    expect((await f.store.stateReader.team!(runId))?.members.length ?? 1).toBe(1);
  } finally {
    await f.close();
  }
});

it('applies a Mode default preset and gives explicitly submitted teams and presets priority', async () => {
  const f = await createModeHarness(async () => ({ response: nativeResponse() }), { mode: 'planned' });
  try {
    await writeFile(
      f.configFile!,
      (await readFile(f.configFile!, 'utf8')) +
        `
[modes."planned@1".team]
default_preset = "review"

[modes."missing-preset@1".team]
default_preset = "undefined-template"

[[team_presets.review.members]]
id = "reviewer"
parent = "main"
task = "Review {{prompt}}"

[[team_presets.edit.members]]
id = "editor"
parent = "main"
task = "Edit {{prompt}}"
`,
    );
    await f.start();
    const target = await f.createWorkspaceAndSession();
    const content = [{ type: 'text' as const, text: 'the project' }];
    for (const { input, memberId, task } of [
      { input: {}, memberId: 'reviewer', task: 'Review the project' },
      { input: { teamPreset: 'edit' }, memberId: 'editor', task: 'Edit the project' },
      {
        input: { config: { team: { members: [{ id: 'custom', parent: 'main', task: '*Direct*' }] } } },
        memberId: 'custom',
        task: '*Direct*',
      },
    ]) {
      const { runId } = (await f.send({ type: 'run.submit', input: { ...target, content, ...input } })) as {
        runId: RunId;
      };
      await f.waitFor(runId, 'completed');
      expect((await f.store.stateReader.team!(runId))?.tasks).toMatchObject([
        { memberId, task, status: 'completed' },
      ]);
    }
    await f.send({ type: 'session.mode.select', sessionId: target.sessionId, modeRef: 'missing-preset' });
    await expect(submitModeTurn(f, target, 'Reject missing preset')).rejects.toMatchObject({
      code: 'INVALID_CONFIG',
      message: expect.stringContaining('team.default_preset for Mode missing-preset@1'),
    });
    const { runId } = (await f.send({
      type: 'run.submit',
      input: { ...target, content, teamPreset: 'edit' },
    })) as { runId: RunId };
    await f.waitFor(runId, 'completed');
  } finally {
    await f.close();
  }
});

it('resolves Mode runtime tuning with partial Run overrides and rejects invalid settings', async () => {
  const f = await createModeHarness(() => ({ response: nativeResponse() }), { mode: 'tuned' });
  try {
    const file = f.configFile!;
    const toml =
      (await readFile(file, 'utf8')) +
      `
[run_defaults]
model_timeout_ms = 120000
model_idle_timeout_ms = 8000
model_total_timeout_ms = 160000
shell_timeout_ms = 2400
max_parallel_tools = 2
[modes."tuned@1".limits]
model_timeout_ms = 200000
stream_idle_timeout_ms = 9000
shell_timeout_ms = 3600
max_parallel_tools = 6
[modes."tuned@1".retry]
model_max_attempts_per_call = 2
tool_max_attempts_per_call = 4
base_delay_ms = 10
max_delay_ms = 50
[modes."tuned@1".compaction]
enabled = false
threshold_ratio = 0.7
max_headroom_tokens = 8000
headroom_ratio = 0.08
min_recent_steps = 3
tail_window_ratio = 0.2
preflight_window_ratio = 0.75
max_halvings = 2
min_prefix_chars = 144
summary_timeout_ms = 12000
`;
    for (const [valid, invalid] of [
      ['model_timeout_ms = 200000', `model_timeout_ms = ${hardLimits.modelTimeoutMs + 1}`],
      ['stream_idle_timeout_ms = 9000', 'stream_idle_timeout_ms = 0'],
      ['shell_timeout_ms = 3600', 'shell_timeout_ms = -1'],
      ['max_parallel_tools = 6', `max_parallel_tools = ${hardLimits.maxParallelTools + 1}`],
      ['tool_max_attempts_per_call = 4', 'tool_max_attempts_per_call = 1.5'],
      ['base_delay_ms = 10', 'base_delay_ms = 51'],
      ['threshold_ratio = 0.7', 'threshold_ratio = 1.1'],
      ['summary_timeout_ms = 12000', 'summary_timeout_ms = 0'],
    ])
      expect(() => parseProviderToml(toml.replace(valid!, invalid!))).toThrow();
    await writeFile(file, toml);
    await f.start();
    const target = await f.createWorkspaceAndSession();
    const decode = (config: object) =>
      decodeCommand(
        JSON.stringify({
          protocolVersion: 1,
          requestId: randomUUID(),
          commandId: randomUUID(),
          command: {
            type: 'run.submit',
            input: { ...target, content: [{ type: 'text', text: 'Verify runtime tuning' }], config },
          },
        }),
      );
    const submit = async (config: object) => {
      const { commandId, command } = decode(config);
      const { runId } = (await f.send(command, commandId)) as { runId: RunId };
      await f.waitFor(runId, 'completed');
      return (await f.store.environmentReader.load(runId)).config;
    };
    const expectTuning = {
      limits: {
        modelTimeoutMs: 200000,
        streamIdleTimeoutMs: 9000,
        requestTotalTimeoutMs: 160000,
        shellTimeoutMs: 3600,
        maxParallelTools: 6,
      },
      retry: { modelMaxAttemptsPerCall: 2, toolMaxAttemptsPerCall: 4, baseDelayMs: 10, maxDelayMs: 50 },
      compaction: {
        enabled: false,
        thresholdRatio: 0.7,
        maxHeadroomTokens: 8000,
        headroomRatio: 0.08,
        minRecentSteps: 3,
        tailWindowRatio: 0.2,
        preflightWindowRatio: 0.75,
        maxHalvings: 2,
        minPrefixChars: 144,
        summaryTimeoutMs: 12000,
      },
    };
    expect(await submit({})).toMatchObject(expectTuning);
    expect(
      await submit({
        limits: { requestTotalTimeoutMs: 133000, modelTimeoutMs: 150000, maxParallelTools: 8 },
        retry: { modelMaxAttemptsPerCall: 5, maxDelayMs: 90 },
        compaction: { enabled: true, summaryTimeoutMs: 16000 },
      }),
    ).toMatchObject({
      limits: {
        ...expectTuning.limits,
        requestTotalTimeoutMs: 133000,
        modelTimeoutMs: 150000,
        maxParallelTools: 8,
      },
      retry: { ...expectTuning.retry, modelMaxAttemptsPerCall: 5, maxDelayMs: 90 },
      compaction: { ...expectTuning.compaction, enabled: true, summaryTimeoutMs: 16000 },
    });
    expect(() => decode({ compaction: { tailWindowRatio: -0.1 } })).toThrow();
    expect(() => decode({ retry: { toolMaxAttemptsPerCall: 0 } })).toThrow();
    const before = await f.store.head();
    for (const config of [
      { retry: { baseDelayMs: 51 } },
      { limits: { requestTotalTimeoutMs: hardLimits.requestTotalTimeoutMs + 1 } },
    ]) {
      const { command, commandId } = decode(config);
      await expect(f.send(command, commandId)).rejects.toMatchObject({ code: 'INVALID_CONFIG' });
    }
    expect(await f.store.head()).toBe(before);
    await f.store.rebuild();
  } finally {
    await f.close();
  }
});

it('uses the frozen Mode retry attempt cap for model failures', async () => {
  let attempts = 0;
  const f = await createModeHarness(
    () => {
      if (++attempts <= 2)
        return { status: 503, response: { error: { message: 'Temporary fixture failure' } } };
      return { response: nativeResponse() };
    },
    { mode: 'retry-test' },
  );
  try {
    const file = f.configFile!;
    await writeFile(
      file,
      (await readFile(file, 'utf8')) +
        `
[modes."retry-test@1".retry]
model_max_attempts_per_call = 1
base_delay_ms = 1
max_delay_ms = 1
`,
    );
    await f.start();
    const target = await f.createWorkspaceAndSession();
    const { runId } = await submitModeTurn(f, target, 'Mode retry cap');
    await f.waitFor(runId, 'failed');
    expect(attempts).toBe(1);
    const overridden = (await f.send({
      type: 'run.submit',
      input: {
        ...target,
        content: [{ type: 'text', text: 'Explicit retry cap' }],
        config: { retry: { modelMaxAttemptsPerCall: 2 } },
      },
    })) as { runId: RunId };
    await f.waitFor(overridden.runId, 'completed');
    expect(attempts).toBe(3);
  } finally {
    await f.close();
  }
});

it('discovers skills from the active Mode package and loads them using the skill tool', async () => {
  let loadNext = true;
  const f = await createModeHarness(
    () => {
      if (!loadNext) return { response: nativeResponse() };
      loadNext = false;
      return {
        response: nativeResponse([
          callItem('skill', '{"action":"load","skill":"bundled-workflow"}', 'load-mode-skill'),
        ]),
      };
    },
    { mode: 'sample' },
  );
  try {
    vi.stubEnv('HOME', f.home);
    vi.stubEnv('USERPROFILE', f.home);
    const sample = path.join(f.home, 'modes', 'sample-package');
    const other = path.join(f.home, 'modes', 'other-package');
    async function writeSkill(root: string, name: string, description: string, instructions: string) {
      const dir = path.join(root, name);
      await mkdir(dir, { recursive: true });
      await writeFile(
        path.join(dir, 'SKILL.md'),
        `---\nname: ${name}\ndescription: ${description}\n---\n${instructions}`,
      );
    }
    await writeSkill(
      path.join(sample, 'skills'),
      'bundled-workflow',
      'Mode workflow',
      'BUNDLED_INSTRUCTIONS',
    );
    await writeSkill(path.join(sample, 'skills'), 'shared-workflow', 'Mode copy', 'MODE_SHARED');
    await writeSkill(path.join(f.home, 'skills'), 'shared-workflow', 'User copy', 'USER_SHARED');
    await writeSkill(
      path.join(f.root, '.saturn', 'skills'),
      'shared-workflow',
      'Workspace copy',
      'PROJECT_SHARED',
    );
    await writeSkill(path.join(f.home, 'skills'), 'user-workflow', 'User workflow', 'USER_INSTRUCTIONS');
    await writeSkill(path.join(other, 'skills'), 'other-workflow', 'Other Mode', 'OTHER_INSTRUCTIONS');
    await writeFile(path.join(sample, 'mode.toml'), '[modes."sample@1"]\ndisplay_name = "Sample"');
    await writeFile(path.join(other, 'mode.toml'), '[modes."other@1"]\ndisplay_name = "Other"');
    await f.start();
    const target = await f.createWorkspaceAndSession();
    expect(f.host.status.discoveredSkills).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'bundled-workflow', scope: 'mode', source: 'mode:sample@1' }),
        expect.objectContaining({ name: 'shared-workflow', scope: 'project', description: 'Workspace copy' }),
        expect.objectContaining({ name: 'user-workflow', scope: 'user' }),
      ]),
    );
    expect(f.host.status.discoveredSkills?.map(({ name }) => name)).not.toContain('other-workflow');
    const { runId } = await submitModeTurn(f, target, 'Load the bundled workflow');
    await f.waitFor(runId, 'completed');
    const { tools } = await f.store.runDetails(runId);
    expect(
      tools.find(({ call }) => call.providerCallId === 'load-mode-skill')?.result?.outcome,
    ).toMatchObject({
      status: 'success',
      content: [{ type: 'text', text: expect.stringContaining('BUNDLED_INSTRUCTIONS') }],
    });
    expect(JSON.stringify(f.fixture.requests[0]?.body)).toContain('bundled-workflow');
    expect(JSON.stringify(f.fixture.requests[0]?.body)).not.toContain('BUNDLED_INSTRUCTIONS');
    await f.send({ type: 'session.mode.select', sessionId: target.sessionId, modeRef: 'other' });
    const switched = await submitModeTurn(f, target, 'Use the other Mode');
    await f.waitFor(switched.runId, 'completed');
    const lastRequest = JSON.stringify(f.fixture.requests.at(-1)?.body.instructions);
    expect(lastRequest).toContain('other-workflow');
    expect(lastRequest).not.toContain('bundled-workflow');
  } finally {
    await f.close();
  }
});

it('freezes role tool permissions and reasoning for submitted teams and rejects hidden calls', async () => {
  const firstRequests = new Set<string>();
  const latestUserText = (body: Record<string, unknown>) =>
    JSON.stringify((body.input as { role?: string }[]).filter(({ role }) => role === 'user').at(-1)) ?? '';
  const f = await createModeHarness(
    (body) => {
      const text = latestUserText(body);
      const marker = ['role-defaults', 'role-explicit', 'worker-defaults', 'worker-explicit'].find((name) =>
        text.includes(name),
      );
      if (!marker || firstRequests.has(marker)) return { response: nativeResponse() };
      firstRequests.add(marker);
      const worker = marker.startsWith('worker');
      return {
        response: nativeResponse([
          callItem(
            'write_file',
            JSON.stringify({ path: marker + '.txt', content: marker }),
            marker + '-write',
          ),
          callItem('shell', JSON.stringify({ command: 'echo fixture' }), marker + '-shell'),
          callItem('alpha_lookup', '{}', marker + '-lookup'),
          ...(worker ? [callItem('list_dir', '{"path":"."}', marker + '-list')] : []),
        ]),
      };
    },
    { mode: 'alpha' },
  );
  try {
    await configureLiveModes(f, true);
    const file = f.configFile!;
    const toml =
      (await readFile(file, 'utf8'))
        .replace(/reasoningEfforts\s*=\s*\[[^\]]*\]/, 'reasoningEfforts = ["low", "medium", "high", "xhigh"]')
        .replace(
          'allowed_tools = ["read_file","alpha_lookup","spawn_team","team_stop_member"]',
          'allowed_tools = ["read_file", "alpha_lookup", "write_file", "shell", "list_dir", "spawn_team"]',
        )
        .replace(
          /(\[modes\."alpha@1"\.tools\]\s+workspace_tools = true\s+)process_manager = false/,
          '$1process_manager = true',
        )
        .replace(/(model_id = "fixed"\r?\n)/, '$1default_reasoning_effort = "high"\n') +
      `
[modes."alpha@1".tools.roles.main]
denied_tools = ["write_file", "shell", "alpha_lookup"]
[modes."alpha@1".tools.roles.worker]
allowed_tools = ["write_file", "shell", "alpha_lookup", "list_dir", "glob"]
[modes."alpha@1".reasoning]
main_effort = "low"
worker_effort = "medium"
`;
    expect(() => parseProviderToml(toml.replace('main_effort = "low"', 'main_effort = "invalid"'))).toThrow();
    await writeFile(file, toml);
    await f.start();
    const target = await f.createWorkspaceAndSession();
    for (const [suffix, explicit] of [
      ['defaults', false],
      ['explicit', true],
    ] as const) {
      const { runId } = (await f.send({
        type: 'run.submit',
        input: {
          ...target,
          content: [{ type: 'text', text: 'role-' + suffix }],
          config: {
            team: { members: [{ id: 'worker', parent: 'main', task: 'worker-' + suffix }] },
            ...(explicit
              ? {
                  responses: { storage: 'local_stateless', reasoning: { effort: 'high' } },
                  workerReasoningEffort: 'xhigh',
                }
              : {}),
          },
        },
      })) as { runId: RunId };
      await f.waitFor(runId, 'completed');
      const main = (await f.store.environmentReader.load(runId)).config;
      const team = (await f.store.stateReader.team!(runId))!;
      const worker = (await f.store.environmentReader.load(runId, team.members[1]!.agentSessionId)).config;
      expect(main.responses.reasoning?.effort).toBe(explicit ? 'high' : 'low');
      expect(worker.responses.reasoning?.effort).toBe(explicit ? 'xhigh' : 'medium');
      const names = (body: Record<string, unknown>) =>
        (body.tools as { name: string }[]).map(({ name }) => name).sort();
      const requests = f.fixture.requests.map(({ body }) => body);
      const mainRequest = requests.find((body) => latestUserText(body).includes('role-' + suffix))!;
      const workerRequest = requests.find((body) => latestUserText(body).includes('worker-' + suffix))!;
      expect(names(mainRequest)).toEqual(['read_file', 'spawn_team']);
      expect(names(workerRequest)).toEqual(['alpha_lookup', 'shell', 'write_file']);
      const { tools } = await f.store.runDetails(runId);
      for (const call of ['write', 'shell', 'lookup'] as const) {
        const blocked = tools.find(
          ({ call: entry }) => entry.providerCallId === 'role-' + suffix + '-' + call,
        );
        const permitted = tools.find(
          ({ call: entry }) => entry.providerCallId === 'worker-' + suffix + '-' + call,
        );
        expect(blocked?.result?.outcome.status).toBe('error');
        expect(permitted?.result?.outcome.status, JSON.stringify(permitted?.result?.outcome)).toBe('success');
      }
      expect(
        tools.find(({ call }) => call.providerCallId === 'worker-' + suffix + '-list')?.result?.outcome
          .status,
      ).toBe('error');
      await expect(access(path.join(f.root, 'role-' + suffix + '.txt'))).rejects.toMatchObject({
        code: 'ENOENT',
      });
      await expect(readFile(path.join(f.root, 'worker-' + suffix + '.txt'), 'utf8')).resolves.toBe(
        'worker-' + suffix,
      );
    }
    await f.store.rebuild();
  } finally {
    await f.close();
  }
});

it('dispatches a worker to its selected Mode and preserves the parent and inherited worker scopes', async () => {
  let mainAttempts = 0;
  let betaAttempts = 0;
  const f = await createModeHarness(
    async (body) => {
      const input = body.input as unknown[];
      const first = JSON.stringify(input[0]);
      if (first.includes('beta-task')) {
        if (betaAttempts++ > 0) return { response: nativeResponse([textItem('beta done')]) };
        return { response: nativeResponse([callItem('beta_lookup', '{}', 'beta-lookup')]) };
      }
      if (first.includes('alpha-task')) return { response: nativeResponse([textItem('alpha done')]) };
      const attempt = mainAttempts++;
      if (attempt >= 3) return { response: nativeResponse() };
      const members =
        attempt < 2
          ? [
              {
                id: 'rejected',
                task: 'Do not dispatch',
                modeRef: attempt === 0 ? 'unknown-mode' : '../invalid',
              },
            ]
          : [
              { id: 'beta', task: 'beta-task', modeRef: 'beta' },
              { id: 'alpha', task: 'alpha-task' },
            ];
      return {
        response: nativeResponse([
          callItem(
            'spawn_team',
            JSON.stringify({ reason: 'Check worker Modes', members }),
            'spawn-' + attempt,
          ),
        ]),
      };
    },
    { mode: 'alpha' },
  );
  try {
    const lifecycle = await configureLiveModes(f, true);
    const configFile = f.configFile!;
    const toml = (await readFile(configFile, 'utf8'))
      .replace(/reasoningEfforts\s*=\s*\[[^\]]*\]/, 'reasoningEfforts = ["low", "medium", "high"]')
      .replace(
        'allowed_tools = ["list_dir","beta_lookup"]',
        'allowed_tools = ["list_dir","beta_lookup","glob"]',
      )
      .replace(
        /(\[modes\."beta@1"\.limits\]\s+max_steps = 12)/,
        '$1\nshell_timeout_ms = 2200\nmax_parallel_tools = 2',
      );
    await writeFile(
      configFile,
      toml +
        `
[modes."beta@1".tools.roles.worker]
allowed_tools = ["list_dir", "beta_lookup"]
[modes."alpha@1".reasoning]
main_effort = "low"
worker_effort = "high"
[modes."beta@1".reasoning]
worker_effort = "medium"
[modes."alpha@1".retry]
model_max_attempts_per_call = 5
[modes."beta@1".retry]
model_max_attempts_per_call = 2
[modes."alpha@1".compaction]
summary_timeout_ms = 14000
[modes."beta@1".compaction]
summary_timeout_ms = 12000
`,
    );
    await f.start();
    const { runId } = (await f.send({
      type: 'run.submit',
      input: {
        ...(await f.createWorkspaceAndSession()),
        content: [{ type: 'text', text: 'Check separate worker Modes' }],
        config: {
          limits: { maxParallelTools: 3 },
          retry: { toolMaxAttemptsPerCall: 7 },
          compaction: { enabled: false },
        },
      },
    })) as { runId: RunId };
    await f.waitFor(runId, 'completed');
    const team = await f.store.stateReader.team!(runId);
    expect(team?.members.map(({ id }) => id)).toEqual(['main', 'beta', 'alpha']);
    expect(
      (await f.store.environmentReader.load(runId, team!.members[1]!.agentSessionId)).config,
    ).toMatchObject({
      modeRef: 'beta@1',
      limits: { maxSteps: 12, shellTimeoutMs: 2200, maxParallelTools: 3 },
      retry: { modelMaxAttemptsPerCall: 2, toolMaxAttemptsPerCall: 7 },
      compaction: { enabled: false, summaryTimeoutMs: 12000 },
      responses: { reasoning: { effort: 'medium' } },
      pluginBindings: {
        contextProviders: expect.arrayContaining([expect.objectContaining({ id: 'beta-context' })]),
      },
    });
    expect(
      (await f.store.environmentReader.load(runId, team!.members[2]!.agentSessionId)).config,
    ).toMatchObject({
      modeRef: 'alpha@1',
      limits: { maxSteps: 14, maxParallelTools: 3 },
      retry: { modelMaxAttemptsPerCall: 5, toolMaxAttemptsPerCall: 7 },
      compaction: { enabled: false, summaryTimeoutMs: 14000 },
      responses: { reasoning: { effort: 'high' } },
    });
    const { tools } = await f.store.runDetails(runId);
    expect(tools.find(({ call }) => call.providerCallId === 'spawn-0')?.result?.outcome).toMatchObject({
      status: 'error',
      error: { code: 'INVALID_TEAM_CONFIG', message: expect.stringContaining('unknown-mode') },
    });
    expect(tools.find(({ call }) => call.providerCallId === 'spawn-1')?.result?.outcome).toMatchObject({
      status: 'error',
    });
    const betaLookup = tools.find(({ call }) => call.providerCallId === 'beta-lookup')?.result?.outcome;
    expect(betaLookup?.status, JSON.stringify(betaLookup)).toBe('success');
    const requests = f.fixture.requests.map(({ body }) => body);
    const beta = requests.filter(({ input }) =>
      JSON.stringify((input as unknown[])[0]).includes('beta-task'),
    );
    const alpha = requests.filter((request) => !beta.includes(request));
    expect(beta).toHaveLength(2);
    expect(alpha.some(({ input }) => JSON.stringify((input as unknown[])[0]).includes('alpha-task'))).toBe(
      true,
    );
    for (const request of beta) {
      expect(JSON.stringify(request.instructions)).toContain('PROMPT_BETA');
      expect(JSON.stringify(request.instructions)).toContain('PLUGIN_BETA');
      expect(JSON.stringify(request.instructions)).not.toContain('PROMPT_ALPHA');
      expect((request.tools as { name: string }[]).map(({ name }) => name).sort()).toEqual([
        'beta_lookup',
        'list_dir',
      ]);
    }
    for (const request of alpha) {
      expect(JSON.stringify(request.instructions)).toContain('PROMPT_ALPHA');
      expect(JSON.stringify(request.instructions)).toContain('PLUGIN_ALPHA');
      expect(JSON.stringify(request.instructions)).not.toContain('PROMPT_BETA');
      expect((request.tools as { name: string }[]).map(({ name }) => name)).toEqual(
        expect.arrayContaining(['read_file', 'alpha_lookup']),
      );
      expect((request.tools as { name: string }[]).map(({ name }) => name)).not.toContain('beta_lookup');
    }
    expect(await lifecycle()).toEqual(['alpha:start', 'beta:start', 'beta:stop']);
    await f.store.rebuild();
    expect((await f.store.stateReader.run(runId)).status).toBe('completed');
  } finally {
    await f.close();
  }
});

it.each(['failed', 'stopped', 'cancelled'] as const)(
  'releases the worker Mode when dispatch is %s',
  async (status) => {
    let dispatched = false;
    let stopSent = false;
    let workerEntered = false;
    let releaseWorker!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseWorker = resolve;
    });
    const f = await createModeHarness(
      async (body) => {
        const input = body.input as unknown[];
        if (JSON.stringify(input[0]).includes('isolated-work')) {
          workerEntered = true;
          if (status === 'failed')
            return {
              status: 400,
              text: JSON.stringify({ error: { message: 'Worker fixture rejected request' } }),
            };
          await gate;
          return { response: nativeResponse() };
        }
        if (dispatched) {
          if (status === 'stopped' && !stopSent && JSON.stringify(input).includes('Stop isolated worker')) {
            stopSent = true;
            return {
              response: nativeResponse([
                callItem(
                  'team_stop_member',
                  JSON.stringify({
                    memberId: 'isolated',
                    reason: 'User requested it',
                  }),
                  'stop-isolated',
                ),
              ]),
            };
          }
          return { response: nativeResponse() };
        }
        dispatched = true;
        return {
          response: nativeResponse([
            callItem(
              'spawn_team',
              JSON.stringify({
                reason: 'Verify Mode reference cleanup',
                members: [{ id: 'isolated', task: 'isolated-work', modeRef: 'beta' }],
              }),
              'spawn-isolated',
            ),
          ]),
        };
      },
      { mode: 'alpha' },
    );
    try {
      const lifecycle = await configureLiveModes(f, true);
      const config = await readFile(f.configFile!, 'utf8');
      await writeFile(f.configFile!, config + '\n[modes."alpha@1".team]\nasync_coordinator = true\n');
      await f.start();
      const target = await f.createWorkspaceAndSession();
      const { runId } = await submitModeTurn(f, target, 'Start isolated worker');
      if (status !== 'failed') await expect.poll(() => workerEntered, { timeout: 5000 }).toBe(true);
      if (status === 'cancelled')
        await f.send({ type: 'run.cancel', runId, reason: 'User cancelled test Run' });
      if (status === 'stopped') await f.send({ type: 'run.steer', runId, content: 'Stop isolated worker' });
      await f.waitFor(runId, status === 'cancelled' ? 'cancelled' : 'completed');
      if (status !== 'cancelled')
        expect((await f.store.stateReader.team!(runId))?.members[1]?.status).toBe(status);
      await expect.poll(lifecycle).toEqual(['alpha:start', 'beta:start', 'beta:stop']);
    } finally {
      releaseWorker();
      await f.close();
    }
  },
);

function submitModeTurn(
  f: Awaited<ReturnType<typeof createModeHarness>>,
  target: { workspaceId: WorkspaceId; sessionId: SessionId },
  text: string,
) {
  return f.send({
    type: 'run.submit',
    input: { ...target, content: [{ type: 'text', text }] },
  }) as Promise<{ runId: RunId }>;
}

it('switches a session at an idle boundary and restores its Mode from SQLite on a new Host', async () => {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  const f = await createModeHarness(
    async (_, index) => {
      if (index === 0) await wait;
      return { response: nativeResponse() };
    },
    { mode: 'alpha@1' },
  );
  try {
    const lifecycle = await configureLiveModes(f);
    await f.start();
    const store = f.store;
    const host = f.host;
    const target = await f.createWorkspaceAndSession();
    const select = { type: 'session.mode.select', sessionId: target.sessionId, modeRef: 'beta' } as const;
    const commandId = randomUUID() as CommandId;
    const { runId: first } = await submitModeTurn(f, target, 'First turn');
    await expect.poll(() => f.fixture.requests.length).toBe(1);
    await expect(f.send(select, commandId)).rejects.toMatchObject({ code: 'SESSION_BUSY' });
    expect(await store.receipt(commandId)).toBeNull();
    release();
    await f.waitFor(first, 'completed');

    const receipt = await f.send(select, commandId);
    expect(validHostCommandResult(select, receipt)).toBe(true);
    expect(receipt).toMatchObject({ mode: { ref: 'beta@1' } });
    expect(await f.send(select, commandId)).toEqual(receipt);
    expect(await f.send({ type: 'session.query', sessionId: target.sessionId })).toMatchObject({
      modeRef: 'beta@1',
    });
    expect(await store.readStream({ kind: 'session', id: target.sessionId }, 0, 100)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'session.mode.selected',
          payload: { modeRef: 'beta@1' },
        }),
      ]),
    );
    expect(await lifecycle()).toEqual(['alpha:start', 'alpha:stop', 'beta:start']);

    const { runId: second } = await submitModeTurn(f, target, 'Second turn');
    await f.waitFor(second, 'completed');
    expect(f.host).toBe(host);
    expect(f.store).toBe(store);
    const firstConfig = (await store.environmentReader.load(first)).config;
    const secondConfig = (await store.environmentReader.load(second)).config;
    expect(firstConfig).toMatchObject({ modeRef: 'alpha@1', limits: { maxSteps: 14 } });
    expect(secondConfig).toMatchObject({ modeRef: 'beta@1', limits: { maxSteps: 7 } });
    expect(firstConfig.toolSnapshot?.definitions.map(({ name }) => name)).toEqual(
      expect.arrayContaining(['alpha_lookup', 'read_file']),
    );
    expect(secondConfig.toolSnapshot?.definitions.map(({ name }) => name).sort()).toEqual([
      'beta_lookup',
      'list_dir',
    ]);
    expect(f.fixture.requests[0]?.body.instructions).toContain('PROMPT_ALPHA');
    expect(f.fixture.requests[0]?.body.instructions).toContain('PLUGIN_ALPHA');
    expect(f.fixture.requests[1]?.body.instructions).toContain('PROMPT_BETA');
    expect(f.fixture.requests[1]?.body.instructions).toContain('PLUGIN_BETA');
    expect(f.fixture.requests[1]?.body.instructions).not.toContain('PLUGIN_ALPHA');

    await f.stop();
    await f.start();
    expect(await f.store.sessionList({ type: 'session.list' })).toMatchObject([{ modeRef: 'beta@1' }]);
    const { runId: third } = await submitModeTurn(f, target, 'After reopening the same database');
    await f.waitFor(third, 'completed');
    expect((await f.store.environmentReader.load(third)).config.modeRef).toBe('beta@1');
  } finally {
    release();
    await f.close();
  }
}, 20000);

it('restores the previous Cordis mount after failed Mode setup and preserves the session', async () => {
  const f = await createModeHarness(() => ({ response: nativeResponse() }), { mode: 'alpha@1' });
  try {
    const lifecycle = await configureLiveModes(f);
    await f.start();
    const target = await f.createWorkspaceAndSession();
    const select = (modeRef: string) =>
      f.send({ type: 'session.mode.select', sessionId: target.sessionId, modeRef });
    await select('alpha');
    const before = await f.store.head();
    await expect(select('unknown')).rejects.toMatchObject({ code: 'INVALID_CONFIG' });
    expect(await lifecycle()).toEqual(['alpha:start']);
    await expect(select('broken')).rejects.toMatchObject({ code: 'MODE_ACTIVATION_FAILED' });
    expect(await f.store.head()).toBe(before);
    expect(await lifecycle()).toEqual([
      'alpha:start',
      'alpha:stop',
      'broken:start',
      'broken:stop',
      'alpha:start',
    ]);
    expect(f.host.pluginGenerations()).toMatchObject([{ id: 'mode-alpha', status: 'active' }]);
    expect(await f.send({ type: 'session.query', sessionId: target.sessionId })).toMatchObject({
      modeRef: 'alpha@1',
    });
    const { runId } = await submitModeTurn(f, target, 'After rollback');
    await f.waitFor(runId, 'completed');
    const { config } = await f.store.environmentReader.load(runId);
    expect(config).toMatchObject({ modeRef: 'alpha@1', limits: { maxSteps: 14 } });
    expect(config.toolSnapshot?.definitions.map(({ name }) => name)).toContain('alpha_lookup');
    expect(f.fixture.requests[0]?.body.instructions).toContain('PLUGIN_ALPHA');
  } finally {
    await f.close();
  }
}, 20000);

it('keeps another session on its original Mode while it is running', async () => {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  const f = await createModeHarness(
    async (_, index) => {
      if (index === 0) await wait;
      return { response: nativeResponse() };
    },
    { mode: 'alpha@1' },
  );
  try {
    const lifecycle = await configureLiveModes(f);
    await f.start();
    const first = await f.createWorkspaceAndSession();
    const { sessionId } = (await f.send({
      type: 'session.create',
      workspaceId: first.workspaceId,
      title: 'Other',
    })) as { sessionId: SessionId };
    const { runId: active } = await submitModeTurn(f, first, 'Keep running');
    await expect.poll(() => f.fixture.requests.length).toBe(1);
    await f.send({ type: 'session.mode.select', sessionId, modeRef: 'beta' });
    const { runId } = await submitModeTurn(f, { workspaceId: first.workspaceId, sessionId }, 'Run on Beta');
    await f.waitFor(runId, 'completed');
    expect(f.fixture.requests[0]?.body.instructions).toContain('PLUGIN_ALPHA');
    expect(f.fixture.requests[1]?.body.instructions).toContain('PLUGIN_BETA');
    expect(await lifecycle()).toEqual(['alpha:start', 'beta:start']);
    release();
    await f.waitFor(active, 'completed');
  } finally {
    release();
    await f.close();
  }
}, 20000);

it('projects removed Mode tools as bounded text and continues with native replay in the new Mode', async () => {
  const f = await createModeHarness(
    (_, index) => ({
      response: nativeResponse(
        index === 0
          ? [
              textItem('around the old tool', 'commentary'),
              callItem(
                'alpha_lookup',
                JSON.stringify({
                  query: 'old-value-' + '📚'.repeat(800) + '-argument-tail',
                }),
                'call_alpha',
              ),
            ]
          : index === 2
            ? [callItem('beta_lookup', '{}', 'call_beta')]
            : [textItem('done', 'final_answer', 'msg_' + index)],
      ),
    }),
    { mode: 'alpha@1' },
  );
  try {
    await configureLiveModes(f);
    await f.start();
    const target = await f.createWorkspaceAndSession();
    const { runId: first } = await submitModeTurn(f, target, 'Use the old lookup');
    await f.waitFor(first, 'completed');
    const { route } = await f.store.environmentReader.load(first);
    const stream = { kind: 'agent_session', id: route.agentSessionId } as const;
    const raw = await f.store.readStream(stream, 0, 100);
    expect(JSON.stringify(raw)).toContain('argument-tail');
    expect(JSON.stringify(raw)).toContain('alpha-result-tail');
    expect(f.fixture.requests[1]?.body.input).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'function_call_output', call_id: 'call_alpha' }),
      ]),
    );

    await f.send({ type: 'session.mode.select', sessionId: target.sessionId, modeRef: 'beta' });
    const { runId: second } = await submitModeTurn(f, target, 'Use the new lookup');
    await f.waitFor(second, 'completed');
    const firstBetaRequest = f.fixture.requests[2]!.body.input as Record<string, unknown>[];
    const secondBetaRequest = f.fixture.requests[3]!.body.input as Record<string, unknown>[];
    for (const input of [firstBetaRequest, secondBetaRequest]) {
      expect(input.some(({ call_id }) => call_id === 'call_alpha')).toBe(false);
      const text = JSON.stringify(input);
      expect(text).toContain('Historical tool unavailable in the current Mode: alpha_lookup');
      expect(text).toContain('Arguments:');
      expect(text).toContain('old-value-');
      expect(text).toContain('Result (success): alpha result:');
      expect(text).toContain('[truncated]');
      expect(text).not.toContain('argument-tail');
      expect(text).not.toContain('alpha-result-tail');
      expect(text).not.toContain('call_alpha');
    }
    expect(firstBetaRequest.every(({ type }) => type === 'message')).toBe(true);
    expect(secondBetaRequest).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'function_call', name: 'beta_lookup', call_id: 'call_beta' }),
        expect.objectContaining({ type: 'function_call_output', call_id: 'call_beta' }),
      ]),
    );
    expect((await f.store.readStream(stream, 0, 100)).slice(0, raw.length)).toEqual(raw);
  } finally {
    await f.close();
  }
}, 20000);
