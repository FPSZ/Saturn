import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { RequestListener } from 'node:http';
import path from 'node:path';
import type { JsonValue, ToolContext, ToolHandler } from '@saturn-universe/core';
import type { SaturnPluginV1, WorkerLifecycleEvent } from '@saturn-universe/plugin-sdk';
import { afterEach, expect, it, vi } from 'vitest';
// @ts-expect-error The bundled plugin is dependency-free JavaScript with an SDK runtime contract.
import pluginEntry from '../plugins/saturn-plugin-ctf/index.mjs';
import { createHostLogger, redactExportValue } from '../apps/runtime-host/src/logger.js';
import { resolvePluginSessionPaths } from '../apps/runtime-host/src/session-paths.js';

const plugin = pluginEntry as SaturnPluginV1;
const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function host(root: string, config = {}) {
  const handlers = new Map<string, ToolHandler>();
  const secrets: string[] = [];
  const reportedStatuses: (Readonly<Record<string, JsonValue>> | undefined)[] = [];
  const syncWorkspaceSubpathsCalls: string[][] = [];
  const lifecycleListeners = new Set<(event: WorkerLifecycleEvent) => void | Promise<void>>();
  const dispose: (() => void | Promise<void>)[] = [];
  const logger = { info: vi.fn(), error: vi.fn() };
  await plugin.setup(
    {
      pluginId: 'ctf',
      pluginVersion: plugin.version,
      workspaceRoot: root,
      logger,
      registerSecret: (value) => secrets.push(value),
      redactValue: (value) => redactExportValue(value, secrets) as JsonValue,
      reportStatus: (status) => reportedStatuses.push(status),
      syncWorkspaceSubpaths: async (ctx, subpaths) => {
        syncWorkspaceSubpathsCalls.push([...subpaths]);
        void ctx;
        return { synced: [...subpaths], skipped: [], partial: false };
      },
      resolveSessionPaths: (sessionId) => resolvePluginSessionPaths(root, sessionId, 'ctf'),
      onWorkerLifecycle: (listener) => {
        lifecycleListeners.add(listener);
        return () => lifecycleListeners.delete(listener);
      },
      resolveWorkspaceAssignment: async ({ agentSessionId }) => {
        if (String(agentSessionId) === 'main') return { role: 'main' };
        if (String(agentSessionId) === 'other') return { role: 'worker', workSubpath: 'task_02' };
        return {
          role: 'worker',
          workSubpath: String(agentSessionId) === 'helper' ? 'task_01/module' : 'task_01',
        };
      },
      registerTool: (definition, handler) => {
        handlers.set(definition.name, handler);
        return () => handlers.delete(definition.name);
      },
      registerHook: vi.fn(),
      registerContextProvider: vi.fn(),
      registerModelProfile: vi.fn(),
      onDispose: (cleanup) => dispose.push(cleanup),
    },
    config,
  );
  const stop = async () => {
    for (const cleanup of dispose.splice(0)) await cleanup();
  };
  cleanups.push(stop);
  return {
    stop,
    secrets,
    reportedStatuses,
    syncWorkspaceSubpathsCalls,
    async emitWorkerLifecycle(event: WorkerLifecycleEvent) {
      for (const listener of lifecycleListeners) {
        await listener(event);
      }
    },
    async call(name: string, input: JsonValue = {}, agentSessionId = 'main', sessionId?: string) {
      const context = {
        agentSessionId,
        agentId: agentSessionId,
        runId: 'run-1',
        ...(sessionId ? { sessionId } : {}),
        signal: AbortSignal.timeout(5_000),
        logger,
      } as unknown as ToolContext;
      return (await handlers.get('ctf_' + name)!.invoke(input, context)).outcome;
    },
  };
}

async function workspace() {
  const root = await mkdtemp(path.resolve('.tmp/ctf-'));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function mockHttp(listener: RequestListener) {
  const server = createServer(listener);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(async () => {
    const stopped = new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeAllConnections();
    await stopped;
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected loopback address');
  return 'http://127.0.0.1:' + address.port;
}

function payload<T>(outcome: Awaited<ReturnType<Awaited<ReturnType<typeof host>>['call']>>) {
  expect(outcome.status, JSON.stringify(outcome)).toBe('success');
  return (outcome as { data: unknown }).data as T;
}

it('scans challenges, persists state across restarts, and shares a ledger only within a challenge', async () => {
  const root = await workspace();
  for (const name of ['task_01', 'task_02']) await mkdir(path.join(root, name));
  await writeFile(path.join(root, 'task_01', 'README.md'), 'Sample description');
  await writeFile(path.join(root, 'task_01', 'input.dat'), 'attachment');
  const a = await host(root, { max_active_challenges: 1, max_helpers_per_challenge: 1 });
  expect(payload(await a.call('scan_workspace'))).toMatchObject({
    challenges: [
      { id: 'task_01', description: 'Sample description', attachments: ['input.dat'], status: 'queued' },
      { id: 'task_02', status: 'queued' },
    ],
  });
  expect(
    payload(
      await a.call(
        'board_update',
        {
          challengeId: 'task_01',
          status: 'running',
          worker: 'solver',
          helpers: ['helper'],
        },
        'worker',
      ),
    ),
  ).toMatchObject({ worker: 'solver', status: 'running' });
  expect(await a.call('board_update', { challengeId: 'task_02', status: 'running' })).toMatchObject({
    error: { code: 'BOARD_SLOTS_FULL' },
  });
  expect(await a.call('board_update', { challengeId: 'task_01', artifacts: ['../../escape'] })).toMatchObject(
    {
      error: { code: 'INVALID_PATH' },
    },
  );
  expect(
    payload(
      await a.call(
        'record_fact',
        {
          category: 'asset',
          confidence: 'verified',
          summary: 'Input exists',
          evidence: 'input.dat',
        },
        'worker',
      ),
    ),
  ).toMatchObject({ id: 'F1', type: 'fact' });
  expect(
    payload(
      await a.call(
        'record_hypothesis',
        {
          title: 'Evidence is complete',
          transition: 'Review the file list',
          status: 'open',
        },
        'helper',
      ),
    ),
  ).toMatchObject({ id: 'H1', type: 'hypothesis' });
  expect(payload(await a.call('query_ledger', {}, 'helper'))).toMatchObject({
    facts: [{ id: 'F1' }],
    hypotheses: [{ id: 'H1' }],
  });
  expect(payload(await a.call('query_ledger', {}, 'other'))).toMatchObject({ facts: [], hypotheses: [] });
  expect(await a.call('query_ledger', { challengeId: 'task_01' }, 'other')).toMatchObject({
    error: { code: 'CHALLENGE_SCOPE_REQUIRED' },
  });
  expect(await a.call('query_ledger', { challengeId: '../task_01' })).toMatchObject({
    error: { code: 'INVALID_PATH' },
  });
  const jsonl = await readFile(path.join(root, '.saturn/plugins/ctf/ledgers/task_01.jsonl'), 'utf8');
  expect(
    jsonl
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line).type),
  ).toEqual(['fact', 'hypothesis']);
  await a.stop();
  const b = await host(root);
  expect(payload(await b.call('board_status', {}, 'helper'))).toMatchObject({
    challenges: [{ id: 'task_01', status: 'running' }],
  });
  expect(payload(await b.call('query_ledger', { challengeId: 'task_01' }))).toMatchObject({
    facts: [{ id: 'F1' }],
    hypotheses: [{ id: 'H1' }],
  });
});

it('serves the inline UI, board snapshots and live SSE and closes the stream on disposal', async () => {
  const root = await workspace();
  const a = await host(root);
  await mkdir(path.join(root, 'task_01'));
  await a.call('scan_workspace');
  const { url } = payload<{ url: string }>(await a.call('board_init', { title: 'Demo board' }));
  expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
  const landing = await fetch(url);
  expect(landing.headers.get('content-security-policy')).toContain("'sha256-");
  expect(await landing.text()).toContain('<canvas');
  const snapshot = await (await fetch(url + '/api/board')).json();
  expect(snapshot).toMatchObject({ metadata: { title: 'Demo board' }, challenges: [{ status: 'queued' }] });
  const foreign = await fetch(url + '/api/board', { headers: { Origin: 'https://example.test' } });
  expect(foreign.status).toBe(403);

  const response = await fetch(url + '/api/events', { signal: AbortSignal.timeout(5000) });
  expect(response.headers.get('content-type')).toContain('text/event-stream');
  const reader = response.body!.getReader();
  const first = Buffer.from((await reader.read()).value!).toString();
  expect(first).toContain('"title":"Demo board"');
  expect(payload(await a.call('board_update', { challengeId: 'task_01', status: 'solved' }))).toMatchObject({
    status: 'solved',
  });
  expect(Buffer.from((await reader.read()).value!).toString()).toContain('"status":"solved"');
  const detail = await (await fetch(url + '/api/board?challengeId=task_01')).json();
  expect(detail.ledger).toEqual({ facts: [], hypotheses: [] });
  await a.stop();
  await expect(fetch(url + '/api/board')).rejects.toThrow();
  await reader.cancel().catch(() => {});
});

it('authenticates CTFd with the login nonce and rejects traversal and CAPTCHA responses', async () => {
  const root = await workspace();
  const a = await host(root);
  let attachment = '/files/hash/data.txt';
  let loginBody = '';
  const url = await mockHttp((req, res) => {
    const data = (value: unknown) => res.end(JSON.stringify({ success: true, data: value }));
    if (req.url === '/login' && req.method === 'GET') {
      res.setHeader('Set-Cookie', 'session=ctfd-initial-value; HttpOnly');
      return void res.end("<form><input value='fixture-nonce' name='nonce'></form>");
    }
    if (req.url === '/login' && req.method === 'POST') {
      req.on('data', (chunk) => {
        loginBody += chunk;
      });
      req.on('end', () => {
        res
          .writeHead(302, { Location: '/challenges', 'Set-Cookie': 'session=ctfd-signed-value; HttpOnly' })
          .end();
      });
      return;
    }
    if (req.headers.authorization === 'Token ctfd-captcha-fixture') return void res.writeHead(429).end();
    if (req.headers.cookie !== 'session=ctfd-signed-value') return void res.writeHead(401).end();
    if (req.url === '/api/v1/challenges') return void data([{ id: 1 }]);
    if (req.url === '/api/v1/challenges/1') {
      return void data({
        name: 'First',
        description: 'ctfd-signed-value',
        category: 'Misc',
        value: 100,
        files: [attachment],
      });
    }
    if (req.url === '/files/hash/data.txt') return void res.end('fixture bytes');
    res.writeHead(404).end();
  });
  expect(
    payload(
      await a.call('platform_connect', {
        platform: 'ctfd',
        baseUrl: url,
        auth: { username: 'demo', password: 'ctfd-password-fixture' },
      }),
    ),
  ).toMatchObject({ connected: true });
  expect(new URLSearchParams(loginBody).get('nonce')).toBe('fixture-nonce');
  expect(a.secrets).toContain('ctfd-password-fixture');
  expect(a.secrets).toContain('ctfd-signed-value');
  for (const location of ['/files/hash/%2e%2e/escape', '/files/hash/x%2Fy', 'http://another.test/file.txt']) {
    attachment = location;
    expect(await a.call('platform_sync')).toMatchObject({ error: { code: 'INVALID_PATH' } });
  }
  attachment = '/files/hash/data.txt';
  expect(payload(await a.call('platform_sync'))).toMatchObject({ imported: 1 });
  expect(await readFile(path.join(root, 'ctfd-1/attachments/data.txt'), 'utf8')).toBe('fixture bytes');
  expect(await readFile(path.join(root, '.saturn/plugins/ctf/board.json'), 'utf8')).not.toContain(
    'ctfd-signed-value',
  );
  expect(
    await a.call('platform_connect', {
      platform: 'ctfd',
      baseUrl: url,
      auth: { token: 'ctfd-captcha-fixture' },
    }),
  ).toMatchObject({ error: { code: 'PLATFORM_CAPTCHA_REQUIRED' } });
});

it('authenticates and imports GZCTF grouped tasks, and registers entire cookies and their values', async () => {
  const root = await workspace();
  const a = await host(root);
  const cookie = 'gz-auth=gz-session-fixture; other=gz-secondary-fixture';
  const url = await mockHttp((req, res) => {
    if (req.url === '/api/account/LogIn') {
      res.setHeader('Set-Cookie', [
        'gz-auth=gz-session-fixture; HttpOnly',
        'other=gz-secondary-fixture; HttpOnly',
      ]);
      return void res.end();
    }
    if (req.headers.cookie !== cookie) return void res.writeHead(403).end();
    if (req.url === '/api/game/7/Details')
      return void res.end(
        JSON.stringify({
          challenges: { Misc: [{ id: 5, solved: 4 }] },
          rank: { solvedChallenges: [{ id: 5, score: 10 }] },
        }),
      );
    if (req.url === '/api/game/7/challenges/5')
      return void res.end(
        JSON.stringify({
          title: 'Fixture',
          content: 'Read the file',
          score: 10,
          context: { url: '/assets/basic.zip' },
        }),
      );
    if (req.url === '/assets/basic.zip') return void res.end('example');
    res.writeHead(404).end();
  });
  expect(
    payload(
      await a.call('platform_connect', {
        platform: 'gzctf',
        baseUrl: url,
        gameId: 7,
        auth: { username: 'demo', password: 'gz-password-fixture' },
      }),
    ),
  ).toMatchObject({ connected: true });
  expect(
    payload(
      await a.call('platform_connect', {
        platform: 'gzctf',
        baseUrl: url,
        gameId: 7,
        auth: { cookie },
      }),
    ),
  ).toMatchObject({ connected: true });
  expect(a.secrets).toEqual(expect.arrayContaining([cookie, 'gz-session-fixture', 'gz-secondary-fixture']));
  expect(payload(await a.call('platform_sync'))).toMatchObject({ imported: 1 });
  expect(payload(await a.call('board_status'))).toMatchObject({
    challenges: [{ id: 'gzctf-7-5', status: 'solved', points: 10, attachments: ['attachments/basic.zip'] }],
  });
});

it('uses credentials registered after logger creation when writing diagnostics', () => {
  const secrets: string[] = [];
  const write = vi.fn();
  const logger = createHostLogger(secrets, { write });
  secrets.push('fixture-cookie-opaque', 'fixture password');
  logger.error({ detail: 'fixture-cookie-opaque' }, 'failed with fixture%20password');
  expect(write.mock.calls[0]?.[0]).not.toMatch(/fixture(?:%20|-)\w+/);
  expect(write.mock.calls[0]?.[0]).toContain('[REDACTED]');
});

async function waitForSse(reader: ReadableStreamDefaultReader<Uint8Array>, needle: string) {
  let buffer = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) throw new Error(`SSE stream closed before receiving ${needle}`);
    buffer += Buffer.from(value).toString();
    if (buffer.includes(needle)) return buffer;
  }
}

it('manages GZCTF dynamic instances with board/SSE sync and degrades cleanly for unsupported CTFd', async () => {
  const root = await workspace();
  const a = await host(root);
  let instanceActionCount = 0;
  const gzUrl = await mockHttp((req, res) => {
    if (req.headers.authorization !== 'Bearer gz-token-fixture') return void res.writeHead(401).end();
    if (req.url === '/api/game/7/Details') {
      return void res.end(
        JSON.stringify({ challenges: { Pwn: [{ id: 5 }] }, rank: { solvedChallenges: [] } }),
      );
    }
    if (req.url === '/api/game/7/challenges/5') {
      return void res.end(JSON.stringify({ title: 'PwnBox', content: 'Connect and pwn', score: 250 }));
    }
    if (req.url === '/api/game/7/container/5' && req.method === 'POST') {
      instanceActionCount += 1;
      return void res.end(
        JSON.stringify({
          entry: '10.10.10.2:31337',
          expectStopAt: '2026-11-27T13:00:00Z',
        }),
      );
    }
    if (req.url === '/api/game/7/container/5/extend' && req.method === 'POST') {
      instanceActionCount += 1;
      return void res.end(
        JSON.stringify({
          host: '10.10.10.2',
          port: 31337,
          expectStopAt: '2026-11-27T13:30:00Z',
        }),
      );
    }
    if (req.url === '/api/game/7/container/5' && req.method === 'DELETE') {
      instanceActionCount += 1;
      return void res.writeHead(204).end();
    }
    res.writeHead(404).end();
  });

  expect(
    payload(
      await a.call('platform_connect', {
        platform: 'gzctf',
        baseUrl: gzUrl,
        gameId: 7,
        auth: { token: 'gz-token-fixture' },
      }),
    ),
  ).toMatchObject({ connected: true });
  expect(payload(await a.call('platform_sync'))).toMatchObject({ imported: 1 });

  const { url: boardUrl } = payload<{ url: string }>(await a.call('board_init', { title: 'GZCTF Event' }));
  const stream = await fetch(boardUrl + '/api/events', { signal: AbortSignal.timeout(5000) });
  const reader = stream.body!.getReader();
  await reader.read(); // initial snapshot

  expect(
    payload(await a.call('platform_instance', { challengeId: 'gzctf-7-5', action: 'start' })),
  ).toMatchObject({
    status: 'ok',
    supported: true,
    active: true,
    host: '10.10.10.2',
    port: 31337,
    entry: '10.10.10.2:31337',
    expiresAt: '2026-11-27T13:00:00.000Z',
  });
  await waitForSse(reader, '10.10.10.2:31337');

  expect(
    payload(await a.call('platform_instance', { challengeId: 'gzctf-7-5', action: 'renew' })),
  ).toMatchObject({
    status: 'ok',
    supported: true,
    active: true,
    expiresAt: '2026-11-27T13:30:00.000Z',
  });
  await waitForSse(reader, '2026-11-27T13:30:00.000Z');

  expect(
    payload(await a.call('platform_instance', { challengeId: 'gzctf-7-5', action: 'stop' })),
  ).toMatchObject({
    status: 'ok',
    supported: true,
    active: false,
  });
  await waitForSse(reader, '"active":false');
  expect(instanceActionCount).toBe(3);

  expect(
    await a.call('platform_instance', { challengeId: 'gzctf-7-5', action: 'start' }, 'other'),
  ).toMatchObject({ error: { code: 'CHALLENGE_SCOPE_REQUIRED' } });
  await reader.cancel().catch(() => {});

  // CTFd without container endpoints degrades gracefully with PLATFORM_UNSUPPORTED
  const ctfdUrl = await mockHttp((req, res) => {
    if (req.headers.authorization !== 'Token ctfd-token-fixture') return void res.writeHead(401).end();
    if (req.url === '/api/v1/challenges')
      return void res.end(JSON.stringify({ success: true, data: [{ id: 2 }] }));
    if (req.url === '/api/v1/challenges/2') {
      return void res.end(
        JSON.stringify({
          success: true,
          data: { name: 'StaticWeb', description: 'No container', category: 'Web', value: 100, files: [] },
        }),
      );
    }
    res.writeHead(404).end();
  });
  expect(
    payload(
      await a.call('platform_connect', {
        platform: 'ctfd',
        baseUrl: ctfdUrl,
        auth: { token: 'ctfd-token-fixture' },
      }),
    ),
  ).toMatchObject({ connected: true });
  expect(payload(await a.call('platform_sync'))).toMatchObject({ imported: 1 });
  expect(
    payload(await a.call('platform_instance', { challengeId: 'ctfd-2', action: 'start' })),
  ).toMatchObject({
    status: 'unsupported',
    supported: false,
    code: 'PLATFORM_UNSUPPORTED',
    challengeId: 'ctfd-2',
    platform: 'ctfd',
    action: 'start',
  });
});

it('enforces wrong-answer dedupe, rate limit, and auto_submit gating on CTFd and GZCTF submissions', async () => {
  const root = await workspace();
  const ctfdSecret = 'ctfd-submit-secret-fixture';
  const attempts: { challenge_id: number; submission: string }[] = [];
  const ctfdUrl = await mockHttp((req, res) => {
    if (req.headers.authorization !== `Token ${ctfdSecret}`) return void res.writeHead(401).end();
    if (req.url === '/api/v1/challenges')
      return void res.end(JSON.stringify({ success: true, data: [{ id: 1 }] }));
    if (req.url === '/api/v1/challenges/1') {
      return void res.end(
        JSON.stringify({
          success: true,
          data: { name: 'Crypto1', description: 'Crack it', category: 'Crypto', value: 150, files: [] },
        }),
      );
    }
    if (req.url === '/api/v1/challenges/attempt' && req.method === 'POST') {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        const parsed = JSON.parse(body) as { challenge_id: number; submission: string };
        attempts.push(parsed);
        if (parsed.submission === 'flag{real}') {
          return void res.end(
            JSON.stringify({
              success: true,
              data: { status: 'correct', message: `Correct (${ctfdSecret})` },
            }),
          );
        }
        return void res.end(
          JSON.stringify({ success: true, data: { status: 'incorrect', message: 'Wrong' } }),
        );
      });
      return;
    }
    res.writeHead(404).end();
  });

  // 1) Default auto_submit = false + 5000ms min interval
  const guarded = await host(root);
  expect(
    payload(
      await guarded.call('platform_connect', {
        platform: 'ctfd',
        baseUrl: ctfdUrl,
        auth: { token: ctfdSecret },
      }),
    ),
  ).toMatchObject({ connected: true });
  expect(payload(await guarded.call('platform_sync'))).toMatchObject({ imported: 1 });

  expect(
    payload(await guarded.call('platform_submit', { challengeId: 'ctfd-1', answer: 'flag{wrong}' })),
  ).toMatchObject({
    submitted: false,
    code: 'CONFIRMATION_REQUIRED',
    title: 'Crypto1',
    preview: 'flag{wrong}',
  });
  expect(attempts).toHaveLength(0);

  expect(
    payload(
      await guarded.call('platform_submit', {
        challengeId: 'ctfd-1',
        answer: 'flag{wrong}',
        confirm: true,
      }),
    ),
  ).toMatchObject({
    submitted: true,
    correct: false,
    status: 'incorrect',
  });
  expect(attempts).toHaveLength(1);

  // Duplicate wrong answer is blocked locally even with surrounding whitespace
  expect(
    payload(
      await guarded.call('platform_submit', {
        challengeId: 'ctfd-1',
        answer: '  flag{wrong}  ',
        confirm: true,
      }),
    ),
  ).toMatchObject({
    submitted: false,
    code: 'DUPLICATE_WRONG_ANSWER',
  });
  expect(attempts).toHaveLength(1);

  // Different answer within default 5000ms interval is rate-limited locally
  const rateLimited = payload<{
    submitted: boolean;
    code: string;
    retryAfterMs: number;
    minIntervalMs: number;
  }>(
    await guarded.call('platform_submit', {
      challengeId: 'ctfd-1',
      answer: 'flag{second_try}',
      confirm: true,
    }),
  );
  expect(rateLimited.submitted).toBe(false);
  expect(rateLimited.code).toBe('RATE_LIMITED');
  expect(rateLimited.minIntervalMs).toBe(5000);
  expect(rateLimited.retryAfterMs).toBeGreaterThan(0);
  expect(rateLimited.retryAfterMs).toBeLessThanOrEqual(5000);
  expect(attempts).toHaveLength(1);
  await guarded.stop();

  // 2) auto_submit = true bypasses confirmation gate, marks solved, pushes SSE, records sanitized ledger fact
  const autoHost = await host(root, { auto_submit: true, submit_min_interval_ms: 10 });
  expect(
    payload(
      await autoHost.call('platform_connect', {
        platform: 'ctfd',
        baseUrl: ctfdUrl,
        auth: { token: ctfdSecret },
      }),
    ),
  ).toMatchObject({ connected: true });
  const { url: boardUrl } = payload<{ url: string }>(
    await autoHost.call('board_init', { title: 'CTFd Board' }),
  );
  const stream = await fetch(boardUrl + '/api/events', { signal: AbortSignal.timeout(5000) });
  const reader = stream.body!.getReader();
  await reader.read();

  const accepted = payload<{
    submitted: boolean;
    correct: boolean;
    status: string;
    boardStatus: string;
    message: string;
  }>(await autoHost.call('platform_submit', { challengeId: 'ctfd-1', answer: 'flag{real}' }));
  expect(accepted).toMatchObject({
    submitted: true,
    correct: true,
    status: 'correct',
    boardStatus: 'solved',
  });
  expect(accepted.message).not.toContain(ctfdSecret);
  expect(accepted.message).toContain('[REDACTED]');
  await waitForSse(reader, '"status":"solved"');
  expect(payload(await autoHost.call('query_ledger', { challengeId: 'ctfd-1' }))).toMatchObject({
    facts: [{ category: 'endpoint', confidence: 'verified' }],
  });
  expect(await readFile(path.join(root, '.saturn/plugins/ctf/ledgers/ctfd-1.jsonl'), 'utf8')).not.toContain(
    ctfdSecret,
  );
  await reader.cancel().catch(() => {});
  await autoHost.stop();

  // 3) GZCTF submission endpoint + already_solved handling
  const gzSubmissions: { flag: string }[] = [];
  const gzUrl = await mockHttp((req, res) => {
    if (req.headers.authorization !== 'Bearer gz-submit-token') return void res.writeHead(401).end();
    if (req.url === '/api/game/7/Details') {
      return void res.end(
        JSON.stringify({ challenges: { Misc: [{ id: 5 }] }, rank: { solvedChallenges: [] } }),
      );
    }
    if (req.url === '/api/game/7/challenges/5' && req.method === 'GET') {
      return void res.end(JSON.stringify({ title: 'Sanity', content: 'Submit flag', score: 50 }));
    }
    if (req.url === '/api/game/7/challenges/5' && req.method === 'POST') {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        const parsed = JSON.parse(body) as { flag: string };
        gzSubmissions.push(parsed);
        if (parsed.flag === 'flag{gz_ok}') {
          return void res.end(JSON.stringify({ status: 'Accepted', message: 'Nice' }));
        }
        return void res.end(JSON.stringify({ status: 'AlreadySolved', message: 'Already solved' }));
      });
      return;
    }
    res.writeHead(404).end();
  });

  const gzHost = await host(root, { auto_submit: true, submit_min_interval_ms: 0 });
  expect(
    payload(
      await gzHost.call('platform_connect', {
        platform: 'gzctf',
        baseUrl: gzUrl,
        gameId: 7,
        auth: { token: 'gz-submit-token' },
      }),
    ),
  ).toMatchObject({ connected: true });
  expect(payload(await gzHost.call('platform_sync'))).toMatchObject({ imported: 1 });
  expect(
    payload(await gzHost.call('platform_submit', { challengeId: 'gzctf-7-5', answer: 'flag{gz_ok}' })),
  ).toMatchObject({
    submitted: true,
    correct: true,
    status: 'correct',
    boardStatus: 'solved',
  });
  expect(
    payload(await gzHost.call('platform_submit', { challengeId: 'gzctf-7-5', answer: 'flag{gz_again}' })),
  ).toMatchObject({
    submitted: true,
    correct: true,
    status: 'already_solved',
    boardStatus: 'solved',
  });
  expect(gzSubmissions).toEqual([{ flag: 'flag{gz_ok}' }, { flag: 'flag{gz_again}' }]);
  expect(payload(await gzHost.call('board_status', { challengeId: 'gzctf-7-5' }))).toMatchObject({
    challenges: [{ id: 'gzctf-7-5', status: 'solved' }],
  });
});

it('authenticates CTF Plus via portal SSO, preserves Path=/ session cookie, syncs rich-text tasks & attachments, and handles instances & submissions', async () => {
  const root = await workspace();
  const a = await host(root, { auto_submit: true, submit_min_interval_ms: 0 });
  const portalToken = 'ctfplus-portal-token-fixture';
  const ssoTicket = 'ctfplus-sso-ticket-fixture';
  const sessionCookie = 'ctfplus-session-cookie-fixture';

  const portalUrl = await mockHttp((req, res) => {
    if (req.url === '/api/home/getPlatformVersion') {
      return void res.end(JSON.stringify({ code: 200, msg: 'OK', data: { captchaRequired: false } }));
    }
    if (req.url === '/api/user/userLogin' && req.method === 'POST') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const parsed = JSON.parse(body) as { account: string; passWord: string };
        if (parsed.account !== 'demo@example.test' || parsed.passWord !== 'ctfplus-pass-fixture') {
          return void res.end(JSON.stringify({ code: 400, msg: '账号或密码错误' }));
        }
        res.end(JSON.stringify({ code: 200, msg: 'OK', data: { token: portalToken } }));
      });
      return;
    }
    if (req.headers.authorization !== portalToken) return void res.writeHead(401).end();
    if (req.url === '/api/competition/getMyJoinedCompetitionList') {
      return void res.end(
        JSON.stringify({
          code: 200,
          msg: 'OK',
          data: { competitions: [{ id: '2116462668255596544', shortName: 'myctf2026', name: 'MYCTF 2026' }] },
        }),
      );
    }
    if (req.url === '/api/user/generateTmpLoginVerifyToken') {
      return void res.end(JSON.stringify({ code: 200, msg: 'OK', data: { token: ssoTicket } }));
    }
    res.writeHead(404).end();
  });

  const nodeUrl = await mockHttp((req, res) => {
    if (req.url === `/api/user/getBase?token=${encodeURIComponent(ssoTicket)}`) {
      res.setHeader('Set-Cookie', [
        `SessionStore=${sessionCookie}; Path=/; Max-Age=10800; HttpOnly`,
        'SessionStore=; Path=/api/user; Max-Age=0; HttpOnly',
        'SessionStore=; Path=/user; Max-Age=0; HttpOnly',
        'SessionStore=; Path=/api; Max-Age=0; HttpOnly',
      ]);
      return void res.end(JSON.stringify({ code: 200, msg: 'OK', data: { privilege: 1 } }));
    }
    if (req.headers.cookie !== `SessionStore=${sessionCookie}`) {
      return void res.writeHead(401).end('token缺失，请重新登录');
    }
    if (req.url === '/api/setting/getPartialMatchSetting') {
      return void res.end(
        JSON.stringify({
          code: 200,
          msg: 'OK',
          data: {
            match_setting: {
              match_name: 'MYCTF 2026',
              short_description: 'myctf2026',
              start_time: 1794186000,
              end_time: 1796547600,
            },
          },
        }),
      );
    }
    if (req.url === '/api/setting/getTagList') {
      return void res.end(
        JSON.stringify({
          code: 200,
          msg: 'OK',
          data: {
            tag_list: [
              { tag_id: 1, tag_name: 'Web', is_hidden: false },
              { tag_id: 2, tag_name: '无动态环境', is_hidden: true },
              { tag_id: 3, tag_name: 'Week1', is_hidden: false },
            ],
          },
        }),
      );
    }
    if (req.url === '/api/challenge/getChallengeList') {
      return void res.end(
        JSON.stringify({
          code: 200,
          msg: 'OK',
          data: {
            challenges: [{ challenge_id: 4, challenge_name: 'Jiantu', score: 208, is_solved: false }],
          },
        }),
      );
    }
    if (req.url === '/api/challenge/getChallengeDetailInfo') {
      return void res.end(
        JSON.stringify({
          code: 200,
          msg: 'OK',
          data: {
            challenge: {
              challenge_id: 4,
              challenge_name: 'Jiantu',
              short_des: JSON.stringify({
                type: 'doc',
                content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Find the bug' }] }],
              }),
              hint: [{ hint_id: 1, challenge_id: 4, content: 'Check /api' }],
              tags: [
                { tag_id: 3, tag_name: 'Week1', is_hidden: false },
                { tag_id: 1, tag_name: 'Web', is_hidden: false },
                { tag_id: 2, tag_name: '动态环境', is_hidden: true },
              ],
              current_score: 208,
              is_solved: false,
              attachments: [
                {
                  attachment_id: 0,
                  attachment_name: 'challenge2.zip',
                  attachment_path: 'v3765GZHaq5cMoTJIizr5Mw1',
                },
              ],
            },
          },
        }),
      );
    }
    if (req.url === '/api/file/v3765GZHaq5cMoTJIizr5Mw1') {
      return void res.end('zip-fixture-bytes');
    }
    if (req.url === '/api/challenge/startChallenge') {
      return void res.end(
        JSON.stringify({
          code: 200,
          msg: 'OK',
          data: { address: '127.0.0.1:28080', rest_time: 1800, container_id: 'c-4' },
        }),
      );
    }
    if (req.url === '/api/challenge/delayChallenge') {
      return void res.end(JSON.stringify({ code: 200, msg: 'OK', data: { result: true } }));
    }
    if (req.url === '/api/challenge/userGetContainerList') {
      return void res.end(
        JSON.stringify({
          code: 200,
          msg: 'OK',
          data: {
            containers: [{ challenge_id: 4, address: '127.0.0.1:28080', container_delete_time: 1800000000 }],
          },
        }),
      );
    }
    if (req.url === '/api/challenge/stopChallenge') {
      return void res.end(JSON.stringify({ code: 200, msg: 'OK', data: { result: true } }));
    }
    if (req.url === '/api/challenge/submitFlag') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const parsed = JSON.parse(body) as { challenge_id: number; flag: string };
        if (parsed.flag === 'flag{plus_ok}') {
          return void res.end(JSON.stringify({ code: 200, msg: 'OK', data: { correct: true } }));
        }
        res.end(JSON.stringify({ code: 400, msg: 'Flag错误' }));
      });
      return;
    }
    res.writeHead(404).end();
  });

  expect(
    payload(
      await a.call('platform_connect', {
        platform: 'ctfplus',
        baseUrl: nodeUrl,
        portalBaseUrl: portalUrl,
        auth: { username: 'demo@example.test', password: 'ctfplus-pass-fixture' },
      }),
    ),
  ).toMatchObject({
    connected: true,
    platform: 'ctfplus',
    competition: { title: 'MYCTF 2026', subtitle: 'myctf2026', categories: ['Web'] },
  });
  expect(a.secrets).toEqual(
    expect.arrayContaining(['ctfplus-pass-fixture', portalToken, ssoTicket, sessionCookie]),
  );

  expect(payload(await a.call('platform_sync'))).toMatchObject({ imported: 1 });
  expect(await readFile(path.join(root, 'ctfplus-4/attachments/challenge2.zip'), 'utf8')).toBe(
    'zip-fixture-bytes',
  );
  const desc = await readFile(path.join(root, 'ctfplus-4/platform-description.md'), 'utf8');
  expect(desc).toContain('Find the bug');
  expect(desc).toContain('Check /api');
  expect(payload(await a.call('board_status'))).toMatchObject({
    metadata: { title: 'MYCTF 2026', subtitle: 'myctf2026', categories: ['Web'] },
    challenges: [
      { id: 'ctfplus-4', category: 'Web', points: 208, attachments: ['attachments/challenge2.zip'] },
    ],
  });

  expect(
    payload(await a.call('platform_instance', { challengeId: 'ctfplus-4', action: 'start' })),
  ).toMatchObject({ active: true, host: '127.0.0.1', port: 28080, entry: '127.0.0.1:28080' });
  expect(
    payload(await a.call('platform_instance', { challengeId: 'ctfplus-4', action: 'renew' })),
  ).toMatchObject({ active: true, host: '127.0.0.1', port: 28080 });
  expect(
    payload(await a.call('platform_instance', { challengeId: 'ctfplus-4', action: 'stop' })),
  ).toMatchObject({ active: false });

  expect(
    payload(await a.call('platform_submit', { challengeId: 'ctfplus-4', answer: 'flag{bad}' })),
  ).toMatchObject({ submitted: true, correct: false, status: 'incorrect', message: 'Flag错误' });
  expect(
    payload(await a.call('platform_submit', { challengeId: 'ctfplus-4', answer: 'flag{plus_ok}' })),
  ).toMatchObject({ submitted: true, correct: true, status: 'correct', boardStatus: 'solved' });
});

it('supports CTF Plus official Agent API token mode', async () => {
  const root = await workspace();
  const a = await host(root, { auto_submit: true, submit_min_interval_ms: 0 });
  const agentToken = 'ctfplus-agent-token-fixture';
  const url = await mockHttp((req, res) => {
    if (req.headers.authorization !== `Bearer ${agentToken}`) return void res.writeHead(401).end();
    if (req.url === '/api/agent/v1/challenges/list') {
      return void res.end(
        JSON.stringify({
          code: 200,
          msg: 'OK',
          data: { challenges: [{ challenge_id: 9, challenge_name: 'AgentTask', score: 100 }] },
        }),
      );
    }
    if (req.url === '/api/agent/v1/challenges/detail') {
      return void res.end(
        JSON.stringify({
          code: 200,
          msg: 'OK',
          data: {
            challenge: {
              challenge_id: 9,
              challenge_name: 'AgentTask',
              short_des: 'Agent mode challenge',
              current_score: 100,
              tags: [{ tag_name: 'Crypto', is_hidden: false }],
              attachments: [{ attachment_name: 'task.py', attachment_path: 'hash-task-py' }],
            },
          },
        }),
      );
    }
    if (req.url === '/api/agent/v1/attachments/download' && req.method === 'POST') {
      return void res.end('print("flag")');
    }
    if (req.url === '/api/agent/v1/runtimes/start' || req.url === '/api/agent/v1/runtimes/stop') {
      return void res.end(JSON.stringify({ code: 200, msg: 'OK', data: {} }));
    }
    if (req.url === '/api/agent/v1/runtimes/inspect') {
      return void res.end(
        JSON.stringify({
          code: 200,
          msg: 'OK',
          data: {
            expiresAt: 1800000000,
            endpoints: [{ host: '10.0.0.5', port: 9999, address: '10.0.0.5:9999' }],
          },
        }),
      );
    }
    if (req.url === '/api/agent/v1/submissions/flag') {
      return void res.end(JSON.stringify({ code: 200, msg: 'OK', data: { alreadySolved: true } }));
    }
    res.writeHead(404).end();
  });

  expect(
    payload(
      await a.call('platform_connect', {
        platform: 'ctfplus',
        baseUrl: url,
        auth: { token: agentToken },
      }),
    ),
  ).toMatchObject({ connected: true, platform: 'ctfplus' });
  expect(payload(await a.call('platform_sync'))).toMatchObject({ imported: 1 });
  expect(await readFile(path.join(root, 'ctfplus-9/attachments/task.py'), 'utf8')).toBe('print("flag")');
  expect(
    payload(await a.call('platform_instance', { challengeId: 'ctfplus-9', action: 'start' })),
  ).toMatchObject({ active: true, host: '10.0.0.5', port: 9999 });
  expect(
    payload(await a.call('platform_submit', { challengeId: 'ctfplus-9', answer: 'flag{agent}' })),
  ).toMatchObject({ submitted: true, correct: true, status: 'already_solved', boardStatus: 'solved' });
});

it('enforces remote instance lease quota, idempotent start, cooldown, TTL expiry, and auto_stop_on_solve', async () => {
  const root = await workspace();
  let startCalls = 0;
  let renewCalls = 0;
  let stopCalls = 0;
  let failStop = false;
  let shortTtlMs: number | undefined;

  const url = await mockHttp((req, res) => {
    if (req.headers.authorization !== 'Bearer lease-token-fixture') return void res.writeHead(401).end();
    if (req.url === '/api/game/7/Details') {
      return void res.end(
        JSON.stringify({
          challenges: { Pwn: [{ id: 5 }, { id: 6 }, { id: 7 }] },
          rank: { solvedChallenges: [] },
        }),
      );
    }
    if (req.url?.startsWith('/api/game/7/challenges/')) {
      if (req.method === 'POST') {
        return void res.end(JSON.stringify({ isCorrect: true }));
      }
      const id = req.url.split('/').pop();
      return void res.end(JSON.stringify({ title: `Chall-${id}`, content: 'Solve it', score: 100 }));
    }
    const containerMatch = /^\/api\/game\/7\/container\/(\d+)(\/extend)?$/.exec(req.url ?? '');
    if (containerMatch) {
      const id = containerMatch[1];
      if (containerMatch[2] === '/extend' && req.method === 'POST') {
        renewCalls += 1;
        return void res.end(
          JSON.stringify({
            host: `10.0.0.${id}`,
            port: 30000 + Number(id),
            expectStopAt: new Date(Date.now() + 600_000).toISOString(),
          }),
        );
      }
      if (req.method === 'POST') {
        startCalls += 1;
        const ttl = shortTtlMs ?? 600_000;
        return void res.end(
          JSON.stringify({
            entry: `10.0.0.${id}:${30000 + Number(id)}`,
            expectStopAt: new Date(Date.now() + ttl).toISOString(),
          }),
        );
      }
      if (req.method === 'DELETE') {
        stopCalls += 1;
        if (failStop) return void res.writeHead(500).end('stop failed');
        return void res.writeHead(204).end();
      }
    }
    res.writeHead(404).end();
  });

  // 1) Default lease settings: max_remote_instances=1, instance_cooldown_ms=30000, auto_stop_on_solve=true, unlimited per_challenge_wall_time_ms
  const a = await host(root, { auto_submit: true, submit_min_interval_ms: 0, instance_cooldown_ms: 150 });
  expect(
    payload(
      await a.call('platform_connect', {
        platform: 'gzctf',
        baseUrl: url,
        gameId: 7,
        auth: { token: 'lease-token-fixture' },
      }),
    ),
  ).toMatchObject({ connected: true });
  expect(payload(await a.call('platform_sync'))).toMatchObject({ imported: 3 });

  const initialBoard = payload<{ settings: Record<string, unknown> }>(await a.call('board_status'));
  expect(initialBoard.settings).toMatchObject({
    maxRemoteInstances: 1,
    instanceCooldownMs: 150,
    autoStopOnSolve: true,
  });
  expect(initialBoard.settings.perChallengeWallTimeMs).toBeUndefined();

  const { url: boardUrl } = payload<{ url: string }>(await a.call('board_init', { title: 'Lease Board' }));
  const stream = await fetch(boardUrl + '/api/events', { signal: AbortSignal.timeout(5000) });
  const reader = stream.body!.getReader();
  await reader.read();

  // Start challenge 5 -> hits platform once
  const firstStart = payload(
    await a.call('platform_instance', { challengeId: 'gzctf-7-5', action: 'start' }),
  );
  expect(firstStart).toMatchObject({ status: 'ok', active: true, host: '10.0.0.5', port: 30005 });
  expect(startCalls).toBe(1);

  // Idempotent repeat start for challenge 5 -> returns existing connection info with ZERO platform calls
  const repeatStart = payload(
    await a.call('platform_instance', { challengeId: 'gzctf-7-5', action: 'start' }),
  );
  expect(repeatStart).toMatchObject({
    status: 'ok',
    reused: true,
    active: true,
    host: '10.0.0.5',
    port: 30005,
  });
  expect(startCalls).toBe(1);

  // Start challenge 6 while 5 is active -> locally blocked with REMOTE_QUOTA_EXCEEDED and ZERO platform calls
  const quotaBlocked = payload<{
    status: string;
    code: string;
    maxRemoteInstances: number;
    activeLeases: { challengeId: string; startedAt: string; expiresAt: string | null }[];
  }>(await a.call('platform_instance', { challengeId: 'gzctf-7-6', action: 'start' }));
  expect(quotaBlocked).toMatchObject({
    status: 'blocked',
    code: 'REMOTE_QUOTA_EXCEEDED',
    maxRemoteInstances: 1,
  });
  expect(quotaBlocked.activeLeases).toHaveLength(1);
  expect(quotaBlocked.activeLeases[0]).toMatchObject({ challengeId: 'gzctf-7-5' });
  expect(startCalls).toBe(1);

  // Renew challenge 5 -> updates lease & board & SSE
  const renewed = payload(await a.call('platform_instance', { challengeId: 'gzctf-7-5', action: 'renew' }));
  expect(renewed).toMatchObject({ status: 'ok', active: true, host: '10.0.0.5', port: 30005 });
  expect(renewCalls).toBe(1);

  // Stop challenge 5 -> releases lease, records cooldown, clears board connection, broadcasts SSE
  const stopped = payload(await a.call('platform_instance', { challengeId: 'gzctf-7-5', action: 'stop' }));
  expect(stopped).toMatchObject({ status: 'ok', active: false });
  expect(stopCalls).toBe(1);
  await waitForSse(reader, '"active":false');

  // Immediate start of challenge 6 -> blocked by INSTANCE_COOLDOWN with retryAfterMs and ZERO platform calls
  const cooldownBlocked = payload<{ status: string; code: string; retryAfterMs: number }>(
    await a.call('platform_instance', { challengeId: 'gzctf-7-6', action: 'start' }),
  );
  expect(cooldownBlocked).toMatchObject({ status: 'blocked', code: 'INSTANCE_COOLDOWN' });
  expect(cooldownBlocked.retryAfterMs).toBeGreaterThan(0);
  expect(cooldownBlocked.retryAfterMs).toBeLessThanOrEqual(150);
  expect(startCalls).toBe(1);

  // After cooldown expires -> challenge 6 starts cleanly with short TTL
  await new Promise((resolve) => setTimeout(resolve, 180));
  shortTtlMs = 80;
  expect(
    payload(await a.call('platform_instance', { challengeId: 'gzctf-7-6', action: 'start' })),
  ).toMatchObject({ status: 'ok', active: true, host: '10.0.0.6', port: 30006 });
  expect(startCalls).toBe(2);

  // After lease TTL expires -> expired lease is pruned automatically and challenge 7 starts cleanly
  await new Promise((resolve) => setTimeout(resolve, 110));
  shortTtlMs = 600_000;
  expect(
    payload(await a.call('platform_instance', { challengeId: 'gzctf-7-7', action: 'start' })),
  ).toMatchObject({ status: 'ok', active: true, host: '10.0.0.7', port: 30007 });
  expect(startCalls).toBe(3);

  // Correct flag submission with auto_stop_on_solve=true auto-stops challenge 7 & broadcasts SSE
  const solvedAutoStop = payload(
    await a.call('platform_submit', { challengeId: 'gzctf-7-7', answer: 'flag{ok_7}' }),
  );
  expect(solvedAutoStop).toMatchObject({
    submitted: true,
    correct: true,
    boardStatus: 'solved',
    autoStopped: true,
  });
  expect(stopCalls).toBe(2);
  await waitForSse(reader, '"status":"solved"');

  // When auto-stop fails (HTTP 500), solved status is still persisted and autoStopped=false
  await new Promise((resolve) => setTimeout(resolve, 180));
  expect(
    payload(await a.call('platform_instance', { challengeId: 'gzctf-7-5', action: 'start' })),
  ).toMatchObject({ status: 'ok', active: true });
  failStop = true;
  const solvedStopFailed = payload(
    await a.call('platform_submit', { challengeId: 'gzctf-7-5', answer: 'flag{ok_5}' }),
  );
  expect(solvedStopFailed).toMatchObject({
    submitted: true,
    correct: true,
    boardStatus: 'solved',
    autoStopped: false,
  });
  expect(
    payload<{ challenges: { id: string; status: string }[] }>(
      await a.call('board_status', { challengeId: 'gzctf-7-5' }),
    ).challenges[0],
  ).toMatchObject({ id: 'gzctf-7-5', status: 'solved' });
  await reader.cancel().catch(() => {});

  // 2) auto_stop_on_solve = false & max_remote_instances = 2 & per_challenge_wall_time_ms overrides
  failStop = false;
  const b = await host(root, {
    auto_submit: true,
    submit_min_interval_ms: 0,
    max_remote_instances: 2,
    instance_cooldown_ms: 0,
    auto_stop_on_solve: false,
    per_challenge_wall_time_ms: 60_000,
  });
  expect(
    payload(
      await b.call('platform_connect', {
        platform: 'gzctf',
        baseUrl: url,
        gameId: 7,
        auth: { token: 'lease-token-fixture' },
      }),
    ),
  ).toMatchObject({ connected: true });
  const boardB = payload<{ settings: Record<string, unknown> }>(await b.call('board_status'));
  expect(boardB.settings).toMatchObject({
    maxRemoteInstances: 2,
    instanceCooldownMs: 0,
    autoStopOnSolve: false,
    perChallengeWallTimeMs: 60_000,
  });
  expect(
    payload(await b.call('platform_instance', { challengeId: 'gzctf-7-5', action: 'start' })),
  ).toMatchObject({ status: 'ok', active: true });
  expect(
    payload(await b.call('platform_instance', { challengeId: 'gzctf-7-6', action: 'start' })),
  ).toMatchObject({ status: 'ok', active: true });
  expect(
    payload(await b.call('platform_instance', { challengeId: 'gzctf-7-7', action: 'start' })),
  ).toMatchObject({ status: 'blocked', code: 'REMOTE_QUOTA_EXCEEDED', maxRemoteInstances: 2 });

  const stopCallsBefore = stopCalls;
  expect(
    payload(await b.call('platform_submit', { challengeId: 'gzctf-7-6', answer: 'flag{ok_6}' })),
  ).toMatchObject({
    submitted: true,
    correct: true,
    boardStatus: 'solved',
    autoStopped: false,
  });
  expect(stopCalls).toBe(stopCallsBefore);

  // Unlimited explicit per_challenge_wall_time_ms (0 / 'unlimited') omits perChallengeWallTimeMs
  const c = await host(root, { per_challenge_wall_time_ms: 'unlimited' });
  expect(
    payload<{ settings: Record<string, unknown> }>(await c.call('board_status')).settings
      .perChallengeWallTimeMs,
  ).toBeUndefined();
});

it('auto-starts the board WebUI without ctf_board_init and falls back on EADDRINUSE', async () => {
  const root = await workspace();
  await mkdir(path.join(root, 'task_01'));

  // 1) Auto-starts during plugin setup without ctf_board_init, returning url in scan & status
  const a = await host(root);
  const reportedUrl = a.reportedStatuses.at(-1)?.boardUrl as string;
  expect(reportedUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
  const landing = await fetch(reportedUrl);
  expect(landing.status).toBe(200);
  expect(landing.headers.get('content-security-policy')).toContain("'sha256-");
  const scanRes = payload<{ url: string }>(await a.call('scan_workspace'));
  expect(scanRes.url).toBe(reportedUrl);
  const statusRes = payload<{ url: string }>(await a.call('board_status'));
  expect(statusRes.url).toBe(reportedUrl);
  await a.stop();
  expect(a.reportedStatuses.at(-1)).toBeUndefined();

  // 2) Configured board_port occupied -> falls back gracefully to an ephemeral free port
  const blocker = createServer((_req, res) => res.end('occupied'));
  await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', resolve));
  cleanups.push(async () => {
    const closed = new Promise<void>((resolve) => blocker.close(() => resolve()));
    blocker.closeAllConnections();
    await closed;
  });
  const occupiedPort = (blocker.address() as { port: number }).port;

  const b = await host(root, { board_port: occupiedPort });
  const fallbackUrl = b.reportedStatuses.at(-1)?.boardUrl as string;
  expect(fallbackUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
  expect(new URL(fallbackUrl).port).not.toBe(String(occupiedPort));
  const boardRes = await fetch(fallbackUrl + '/api/board');
  expect(boardRes.status).toBe(200);
});

it('enforces board_token auth with Bearer/query/Cookie, allows board_public_host, and publishes SSE on board writes', async () => {
  const root = await workspace();
  await mkdir(path.join(root, 'task_01'));
  await writeFile(path.join(root, 'task_01', 'README.md'), 'Alpha challenge');
  const token = 'board-secret-token-e5';
  const publicHost = 'board.example.com:8443';

  const platformBase = await mockHttp((req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (reqUrl.pathname === '/api/v1/challenges') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(
        JSON.stringify({
          success: true,
          data: [{ id: 101, name: 'Remote Chall', category: 'web', value: 200, solves: 3 }],
        }),
      );
    }
    if (reqUrl.pathname === '/api/v1/challenges/101') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(
        JSON.stringify({
          success: true,
          data: { id: 101, name: 'Remote Chall', description: 'Solve remote', files: [] },
        }),
      );
    }
    res.writeHead(404);
    res.end();
  });

  const a = await host(root, { board_token: token, board_public_host: publicHost });
  const boardUrl = a.reportedStatuses.at(-1)?.boardUrl as string;
  expect(boardUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
  // Secret registered and never leaked in boardUrl or board.json
  expect(a.secrets).toContain(token);
  expect(boardUrl).not.toContain(token);

  // 1) Unauthenticated requests to /, /api/board, /api/events -> 401
  for (const endpoint of ['/', '/api/board', '/api/events']) {
    const unauth = await fetch(boardUrl + endpoint);
    expect(unauth.status).toBe(401);
  }

  // 2) Wrong token -> 401
  expect(
    (await fetch(boardUrl + '/api/board', { headers: { Authorization: 'Bearer wrong-token' } })).status,
  ).toBe(401);
  expect((await fetch(boardUrl + '/?token=wrong-token')).status).toBe(401);

  // 3) ?token=<token> -> 200 and sets HttpOnly SameSite=Lax Cookie
  const queryRes = await fetch(`${boardUrl}/?token=${encodeURIComponent(token)}`);
  expect(queryRes.status).toBe(200);
  const setCookie = queryRes.headers.get('set-cookie') ?? '';
  expect(setCookie).toContain(`saturn_board_token=${token}`);
  expect(setCookie).toContain('HttpOnly');
  expect(setCookie).toContain('SameSite=Lax');
  expect(setCookie).toContain('Path=/');

  // 4) Cookie auth works on /api/board and /api/events
  const cookieHeader = `saturn_board_token=${token}`;
  const cookieBoard = await fetch(boardUrl + '/api/board', { headers: { Cookie: cookieHeader } });
  expect(cookieBoard.status).toBe(200);

  // 5) Bearer auth works and explicit SSE pushes arrive on scan_workspace, board_init, board_update, platform_sync
  const sseRes = await fetch(boardUrl + '/api/events', {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(5000),
  });
  expect(sseRes.status).toBe(200);
  const reader = sseRes.body!.getReader();
  let sseBuffer = '';
  const readUntil = async (needle: string) => {
    while (true) {
      const sep = sseBuffer.indexOf('\n\n');
      if (sep >= 0) {
        const frame = sseBuffer.slice(0, sep);
        sseBuffer = sseBuffer.slice(sep + 2);
        if (frame.includes(needle)) return frame;
        continue;
      }
      const { value, done } = await reader.read();
      if (done) throw new Error(`SSE stream closed before receiving ${needle}`);
      sseBuffer += Buffer.from(value).toString();
    }
  };
  expect(await readUntil('"revision":0')).toContain('"revision":0');

  payload(await a.call('scan_workspace'));
  expect(await readUntil('"id":"task_01"')).toContain('"id":"task_01"');

  payload(await a.call('board_init', { title: 'Shared E5 Board' }));
  expect(await readUntil('"title":"Shared E5 Board"')).toContain('"title":"Shared E5 Board"');

  payload(await a.call('board_update', { challengeId: 'task_01', status: 'running', worker: 'w1' }));
  expect(await readUntil('"status":"running"')).toContain('"status":"running"');

  payload(
    await a.call('platform_connect', { platform: 'ctfd', baseUrl: platformBase, auth: { token: 'ptok' } }),
  );
  payload(await a.call('platform_sync', { downloadAttachments: false }));
  expect(await readUntil('"title":"Remote Chall"')).toContain('"title":"Remote Chall"');

  // 6) board_public_host allows matching Host and http/https Origin, rejects other Host/Origin with 403
  const parsedBoard = new URL(boardUrl);
  const proxyGet = (headers: Record<string, string>) =>
    new Promise<{ status: number; body: string }>((resolve, reject) => {
      import('node:http').then(({ request }) => {
        const req = request(
          {
            hostname: '127.0.0.1',
            port: Number(parsedBoard.port),
            path: '/api/board',
            method: 'GET',
            headers,
          },
          (res) => {
            let body = '';
            res.on('data', (chunk) => {
              body += chunk;
            });
            res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
          },
        );
        req.on('error', reject);
        req.end();
      });
    });

  const allowedHttps = await proxyGet({
    Host: publicHost,
    Origin: `https://${publicHost}`,
    Authorization: `Bearer ${token}`,
  });
  expect(allowedHttps.status).toBe(200);

  const allowedHttp = await proxyGet({
    Host: publicHost,
    Origin: `http://${publicHost}`,
    Cookie: cookieHeader,
  });
  expect(allowedHttp.status).toBe(200);

  const rejectedHost = await proxyGet({
    Host: 'evil.example.com',
    Authorization: `Bearer ${token}`,
  });
  expect(rejectedHost.status).toBe(403);

  const rejectedOrigin = await proxyGet({
    Host: publicHost,
    Origin: 'https://evil.example.com',
    Authorization: `Bearer ${token}`,
  });
  expect(rejectedOrigin.status).toBe(403);

  // 7) board.json does not contain board_token
  const boardDisk = await readFile(path.join(root, '.saturn/plugins/ctf/board.json'), 'utf8');
  expect(boardDisk).not.toContain(token);
});

it('syncs enriched CTF Plus metadata, filters compact board_status, and invokes syncWorkspaceSubpaths', async () => {
  const root = await workspace();
  const a = await host(root, { auto_submit: true, submit_min_interval_ms: 0 });
  const nodeToken = 'ctfplus-node-token-compact';

  const nodeUrl = await mockHttp((req, res) => {
    if (req.url === `/api/user/getBase?token=${encodeURIComponent(nodeToken)}`) {
      res.setHeader('Set-Cookie', 'SessionStore=compact-cookie-fixture; Path=/; Max-Age=3600; HttpOnly');
      return void res.end(JSON.stringify({ code: 200, msg: 'OK', data: { privilege: 1 } }));
    }
    if (req.headers.cookie !== 'SessionStore=compact-cookie-fixture') {
      return void res.writeHead(401).end();
    }
    if (req.url === '/api/setting/getPartialMatchSetting') {
      return void res.end(
        JSON.stringify({ code: 200, msg: 'OK', data: { match_setting: { match_name: 'MYCTF Compact' } } }),
      );
    }
    if (req.url === '/api/setting/getTagList') {
      return void res.end(
        JSON.stringify({
          code: 200,
          msg: 'OK',
          data: {
            tag_list: [
              { tag_id: 1, tag_name: 'Web', is_hidden: false },
              { tag_id: 2, tag_name: 'Misc', is_hidden: false },
              { tag_id: 3, tag_name: '动态环境', is_hidden: true },
            ],
          },
        }),
      );
    }
    if (req.url === '/api/challenge/getChallengeList') {
      return void res.end(
        JSON.stringify({
          code: 200,
          msg: 'OK',
          data: {
            challenges: [
              {
                challenge_id: 10,
                challenge_name: 'Signin',
                score: 50,
                is_solved: true,
                runtimeMode: 'none',
                difficulty: 1,
                tags: [{ tag_name: 'Misc', is_hidden: false }],
              },
              {
                challenge_id: 20,
                challenge_name: 'PortalWeb',
                score: 200,
                is_solved: false,
                runtimeMode: 'docker',
                difficulty: 3,
                stage_locked: true,
                locked_reason: 'Complete Week1 first',
                tags: [
                  { tag_name: 'Week2', is_hidden: false },
                  { tag_name: 'Web', is_hidden: false },
                  { tag_name: '动态环境', is_hidden: true },
                ],
              },
            ],
          },
        }),
      );
    }
    if (req.url === '/api/challenge/getChallengeDetailInfo') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const parsed = JSON.parse(body) as { id: string };
        if (parsed.id === '10') {
          return void res.end(
            JSON.stringify({
              code: 200,
              msg: 'OK',
              data: {
                challenge: {
                  challenge_id: 10,
                  challenge_name: 'Signin',
                  short_des: 'A'.repeat(200),
                  current_score: 50,
                  sum_solves: 312,
                  difficulty: 0,
                  runtimeMode: 'none',
                  is_docker: false,
                  is_solved: true,
                  tags: [{ tag_name: 'Misc', is_hidden: false }],
                  attachments: [{ attachment_name: 'readme.zip', attachment_path: 'hash-10' }],
                },
              },
            }),
          );
        }
        return void res.end(
          JSON.stringify({
            code: 200,
            msg: 'OK',
            data: {
              challenge: {
                challenge_id: 20,
                challenge_name: 'PortalWeb',
                short_des: 'B'.repeat(300),
                current_score: 200,
                sum_solves: 7,
                difficulty: 3,
                runtimeMode: 'docker',
                is_docker: true,
                is_solved: false,
                address: '10.1.2.3:8080, 10.1.2.4:9090',
                rest_time: 900,
                tags: [
                  { tag_name: 'Week2', is_hidden: false },
                  { tag_name: 'Web', is_hidden: false },
                  { tag_name: '动态环境', is_hidden: true },
                ],
                attachments: [],
              },
            },
          }),
        );
      });
      return;
    }
    if (req.url === '/api/file/hash-10') {
      return void res.end('signin-zip-bytes');
    }
    res.writeHead(404).end();
  });

  expect(
    payload(
      await a.call('platform_connect', {
        platform: 'ctfplus',
        baseUrl: nodeUrl,
        auth: { token: nodeToken },
      }),
    ),
  ).toMatchObject({ connected: true });

  expect(payload(await a.call('platform_sync', { downloadAttachments: true }))).toMatchObject({
    imported: 2,
    synced: 2,
    downloadedAttachments: 1,
    mainWorkspaceSynced: true,
  });
  expect(a.syncWorkspaceSubpathsCalls).toEqual([['ctfplus-10', 'ctfplus-20']]);

  const compact = payload<{
    summary: {
      total: number;
      byStatus: Record<string, number>;
      byCategory: Record<string, number>;
    };
    challenges: Array<Record<string, unknown>>;
  }>(await a.call('board_status', { compact: true }));
  expect(compact.summary).toEqual({
    total: 2,
    byStatus: { queued: 1, running: 0, solved: 1, blocked: 0 },
    byCategory: { Misc: 1, Web: 1 },
  });
  expect(compact.challenges).toHaveLength(2);
  for (const ch of compact.challenges) {
    expect(ch).not.toHaveProperty('description');
  }

  const webOnly = payload<{ challenges: Array<Record<string, unknown>> }>(
    await a.call('board_status', { compact: true, category: 'web', status: 'queued' }),
  );
  expect(webOnly.challenges).toHaveLength(1);
  expect(webOnly.challenges[0]).toMatchObject({
    id: 'ctfplus-20',
    category: 'Web',
    solves: 7,
    difficulty: 3,
    runtimeMode: 'docker',
    hasContainer: true,
    tags: ['Week2', 'Web'],
    locked: true,
    lockedReason: 'Complete Week1 first',
    connection: {
      active: true,
      host: '10.1.2.3',
      port: 8080,
      entry: '10.1.2.3:8080',
    },
  });

  // Single-challenge lookup retains full description even if compact: true is passed
  const single = payload<{ challenges: Array<Record<string, unknown>> }>(
    await a.call('board_status', { challengeId: 'ctfplus-10', compact: true }),
  );
  expect(single.challenges[0]).toMatchObject({
    id: 'ctfplus-10',
    solves: 312,
    hasContainer: false,
    description: 'A'.repeat(200),
  });
});

it('filters ctf_platform_sync and ctf_board_init by categories/challengeIds and tracks worker lifecycle', async () => {
  const root = await workspace();
  const gameUrl = await mockHttp((req, res) => {
    const url = req.url ?? '';
    if (url === '/api/v1/challenges') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          success: true,
          data: [
            { id: 1, name: 'baby_pwn', category: 'Pwn', value: 100, solved_by_me: false },
            { id: 2, name: 'easy_rev', category: 'Reverse', value: 150, solved_by_me: false },
            { id: 3, name: 'easy_web', category: 'Web', value: 200, solved_by_me: false },
          ],
        }),
      );
      return;
    }
    const match = /^\/api\/v1\/challenges\/(\d+)$/.exec(url);
    if (match) {
      const id = Number(match[1]);
      const meta: Record<number, { name: string; category: string; value: number }> = {
        1: { name: 'baby_pwn', category: 'Pwn', value: 100 },
        2: { name: 'easy_rev', category: 'Reverse', value: 150 },
        3: { name: 'easy_web', category: 'Web', value: 200 },
      };
      const entry = meta[id];
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          success: true,
          data: {
            id,
            name: entry!.name,
            category: entry!.category,
            value: entry!.value,
            description: `Description for ${entry!.name}`,
            files: [],
            solved_by_me: false,
          },
        }),
      );
      return;
    }
    res.writeHead(404).end();
  });

  const a = await host(root);
  payload(
    await a.call('platform_connect', {
      platform: 'ctfd',
      baseUrl: gameUrl,
      auth: { token: 'ctfd-scope-token' },
    }),
  );

  const synced = payload<{
    imported: number;
    synced: number;
  }>(await a.call('platform_sync', { categories: ['pwn', 'reverse'] }));
  expect(synced.imported).toBe(2);
  expect(synced.synced).toBe(2);
  const syncedStatus = payload<{ challenges: Array<{ id: string }> }>(
    await a.call('board_status', { compact: true }),
  );
  expect(syncedStatus.challenges.map((c) => c.id)).toEqual(['ctfd-1', 'ctfd-2']);

  // Out-of-scope Web directory was not materialized
  await expect(readFile(path.join(root, 'ctfd-3', 'platform-description.md'), 'utf8')).rejects.toThrow();

  // Syncing all categories then scoping via ctf_board_init prunes out-of-scope queued items
  const fullSync = payload<{ imported: number }>(await a.call('platform_sync'));
  expect(fullSync.imported).toBe(3);

  const scopedBoard = payload<{
    board: { challenges: Array<{ id: string }> };
  }>(
    await a.call('board_init', {
      title: 'ScopedCTF',
      categories: ['Pwn', 'Reverse'],
    }),
  );
  expect(scopedBoard.board.challenges.map((c) => c.id)).toEqual(['ctfd-1', 'ctfd-2']);
  const scopedStatus = payload<{ summary: { total: number } }>(
    await a.call('board_status', { compact: true }),
  );
  expect(scopedStatus.summary.total).toBe(2);

  // Further scoping by challengeIds prunes remaining out-of-scope queued challenge
  const singleScoped = payload<{ board: { challenges: Array<{ id: string }> } }>(
    await a.call('board_init', { title: 'ScopedCTF', challengeIds: ['ctfd-1'] }),
  );
  expect(singleScoped.board.challenges.map((c) => c.id)).toEqual(['ctfd-1']);

  // Restore both scoped challenges for lifecycle tracking test
  await a.call('platform_sync', { categories: ['pwn', 'reverse'] });

  // Depth-1 worker starts -> challenge automatically flips queued -> running
  await a.emitWorkerLifecycle({
    runId: 'run-1',
    phase: 'started',
    memberId: 'pwn-1',
    parentMemberId: 'main',
    workSubpath: 'ctfd-1',
  });
  // Depth-2 helper starts -> attached to ctfd-1.helpers
  await a.emitWorkerLifecycle({
    runId: 'run-1',
    phase: 'started',
    memberId: 'pwn-helper',
    parentMemberId: 'pwn-1',
    workSubpath: 'ctfd-1',
  });
  let afterStart = payload<{
    challenges: Array<{ id: string; status: string; worker?: string; helpers?: string[] }>;
  }>(await a.call('board_status', { challengeId: 'ctfd-1' }));
  expect(afterStart.challenges[0]).toMatchObject({
    id: 'ctfd-1',
    status: 'running',
    worker: 'pwn-1',
    helpers: ['pwn-helper'],
  });

  // Depth-2 helper finishes -> removed from helpers; Depth-1 worker fails -> reverts running -> queued
  await a.emitWorkerLifecycle({
    runId: 'run-1',
    phase: 'completed',
    memberId: 'pwn-helper',
    parentMemberId: 'pwn-1',
    workSubpath: 'ctfd-1',
    status: 'completed',
  });
  await a.emitWorkerLifecycle({
    runId: 'run-1',
    phase: 'completed',
    memberId: 'pwn-1',
    parentMemberId: 'main',
    workSubpath: 'ctfd-1',
    status: 'failed',
  });
  let afterFail = payload<{
    challenges: Array<{ id: string; status: string; worker?: string; helpers?: string[] }>;
  }>(await a.call('board_status', { challengeId: 'ctfd-1' }));
  expect(afterFail.challenges[0]!.status).toBe('queued');
  expect(afterFail.challenges[0]!.helpers ?? []).toEqual([]);

  // Interrupted worker on an already solved challenge preserves solved status
  await a.call('board_update', { challengeId: 'ctfd-2', status: 'solved', note: 'FLAG{ok}' });
  await a.emitWorkerLifecycle({
    runId: 'run-1',
    phase: 'started',
    memberId: 'rev-2',
    parentMemberId: 'main',
    workSubpath: 'ctfd-2',
  });
  await a.emitWorkerLifecycle({
    runId: 'run-1',
    phase: 'completed',
    memberId: 'rev-2',
    parentMemberId: 'main',
    workSubpath: 'ctfd-2',
    status: 'interrupted',
  });
  const afterSolved = payload<{ challenges: Array<{ id: string; status: string }> }>(
    await a.call('board_status', { challengeId: 'ctfd-2' }),
  );
  expect(afterSolved.challenges[0]!.status).toBe('solved');
});

it('renders only active running satellites on Saturn orbit in boardHtml while preserving selection anchor', async () => {
  // @ts-expect-error The bundled plugin view module is plain JS.
  const { boardHtml } = await import('../plugins/saturn-plugin-ctf/src/view.mjs');
  expect(boardHtml).toContain(
    "const orbiting = board.challenges.filter((item) => item.status === 'running');",
  );
  expect(boardHtml).toContain('positionPanel(center, center.r);');
  expect(boardHtml).not.toContain('hit = board.challenges.map');
});

it('releases stale remote lease on stop when CTF Plus reports container already gone (未找到对应容器)', async () => {
  const root = await workspace();
  const nodeUrl = await mockHttp((req, res) => {
    if (req.url === '/api/user/getBase') {
      return void res.end(JSON.stringify({ code: 200, msg: 'OK', data: { privilege: 1 } }));
    }
    if (req.url === '/api/setting/getPartialMatchSetting') {
      return void res.end(
        JSON.stringify({
          code: 200,
          msg: 'OK',
          data: { match_setting: { match_name: 'MYCTF 2026', short_description: 'myctf2026' } },
        }),
      );
    }
    if (req.url === '/api/challenge/getChallengeList') {
      return void res.end(
        JSON.stringify({
          code: 200,
          msg: 'OK',
          data: {
            challenges: [
              { challenge_id: 4, challenge_name: 'pwn46', score: 100, is_solved: false },
              { challenge_id: 5, challenge_name: 'pwn108', score: 120, is_solved: false },
            ],
          },
        }),
      );
    }
    if (req.url === '/api/challenge/getChallengeDetailInfo') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const parsed = JSON.parse(body || '{}') as { id?: string | number };
        const id = Number(parsed.id ?? 4);
        res.end(
          JSON.stringify({
            code: 200,
            msg: 'OK',
            data: {
              challenge: {
                challenge_id: id,
                challenge_name: id === 4 ? 'pwn46' : 'pwn108',
                short_des: `Remote challenge ${id}`,
                tags: [{ tag_id: 1, tag_name: 'Pwn', is_hidden: false }],
                current_score: id === 4 ? 100 : 120,
                is_solved: false,
                is_docker: true,
                attachments: [],
              },
            },
          }),
        );
      });
      return;
    }
    if (req.url === '/api/challenge/startChallenge') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const parsed = JSON.parse(body || '{}') as { id?: string | number };
        const port = Number(parsed.id ?? 4) === 4 ? 28046 : 28108;
        res.end(
          JSON.stringify({
            code: 200,
            msg: 'OK',
            data: { address: `127.0.0.1:${port}`, rest_time: 1800, container_id: `c-${parsed.id}` },
          }),
        );
      });
      return;
    }
    if (req.url === '/api/challenge/stopChallenge') {
      return void res.end(JSON.stringify({ code: 500, msg: '未找到对应容器' }));
    }
    res.writeHead(404).end();
  });

  const a = await host(root, { max_remote_instances: 1, instance_cooldown_ms: 0 });
  payload(
    await a.call('platform_connect', {
      platform: 'ctfplus',
      baseUrl: nodeUrl,
      auth: { cookie: 'SessionStore=ctfplus-stale-lease-cookie' },
    }),
  );
  payload(await a.call('platform_sync'));

  expect(
    payload(await a.call('platform_instance', { challengeId: 'ctfplus-4', action: 'start' })),
  ).toMatchObject({ status: 'ok', active: true, entry: '127.0.0.1:28046' });

  // Quota is now 1/1 -> starting ctfplus-5 is blocked until ctfplus-4 is released
  expect(
    payload(await a.call('platform_instance', { challengeId: 'ctfplus-5', action: 'start' })),
  ).toMatchObject({ status: 'blocked', code: 'REMOTE_QUOTA_EXCEEDED' });

  // Stopping ctfplus-4 receives "未找到对应容器" -> treated as alreadyStopped and releases local lease
  expect(
    payload(await a.call('platform_instance', { challengeId: 'ctfplus-4', action: 'stop' })),
  ).toMatchObject({
    status: 'ok',
    supported: true,
    action: 'stop',
    active: false,
    alreadyStopped: true,
    connection: { active: false },
  });

  // Board and quota now allow starting ctfplus-5 immediately
  const st4 = payload<{
    remoteInstances: { active: unknown[] };
    challenges: Array<{ connection?: { active: boolean } }>;
  }>(await a.call('board_status', { challengeId: 'ctfplus-4' }));
  expect(st4.remoteInstances.active).toHaveLength(0);
  expect(st4.challenges[0]!.connection?.active).toBe(false);

  expect(
    payload(await a.call('platform_instance', { challengeId: 'ctfplus-5', action: 'start' })),
  ).toMatchObject({ status: 'ok', active: true, entry: '127.0.0.1:28108' });
});

it('normalizes container-relative artifact paths in ctf_board_update while rejecting traversal outside challenge', async () => {
  const root = await workspace();
  await mkdir(path.join(root, 'chal_01', 'attachments'), { recursive: true });
  await writeFile(path.join(root, 'chal_01', 'README.md'), 'Reverse me', 'utf8');
  const a = await host(root);
  await a.call('scan_workspace');

  // Depth-1 worker bound to task_01? Wait: host() maps default session -> workSubpath 'task_01', main -> role 'main'
  const updated = payload<{ artifacts: string[] }>(
    await a.call('board_update', {
      challengeId: 'chal_01',
      artifacts: [
        '/workspace/solve.py',
        './attachments/out.txt',
        'chal_01/exp.py',
        'chal_01/./solve.py',
        'nested\\dump.bin',
      ],
    }),
  );
  expect(updated.artifacts).toEqual(['solve.py', 'attachments/out.txt', 'exp.py', 'nested/dump.bin']);

  for (const badPath of ['/etc/passwd', '/workspace/../etc/passwd', '../escape.py', '/workspace']) {
    expect(
      await a.call('board_update', {
        challengeId: 'chal_01',
        artifacts: [badPath],
      }),
    ).toMatchObject({ status: 'error', error: { code: 'INVALID_PATH' } });
  }
});

it('isolates session assets, boards, ledgers, connections, and leases under Option B paths and serves multi-session SSE WebUI', async () => {
  const root = await workspace();
  const baseUrl = await mockHttp(async (req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (reqUrl.pathname === '/api/v1/users/me') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return void res.end(JSON.stringify({ success: true, data: { id: 1, name: 'u' } }));
    }
    if (reqUrl.pathname === '/api/v1/challenges') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return void res.end(
        JSON.stringify({
          success: true,
          data: [{ id: 101, name: 'iso-pwn', value: 100, category: 'Pwn' }],
        }),
      );
    }
    if (reqUrl.pathname === '/api/v1/challenges/101') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return void res.end(
        JSON.stringify({
          success: true,
          data: {
            id: 101,
            name: 'iso-pwn',
            value: 100,
            category: 'Pwn',
            description: 'Isolated challenge body',
            files: ['/files/bin101?token=1'],
          },
        }),
      );
    }
    if (reqUrl.pathname === '/files/bin101') {
      res.writeHead(200);
      return void res.end('ELF-PAYLOAD');
    }
    res.writeHead(404).end();
  });

  const a = await host(root, { max_active_challenges: 2, max_remote_instances: 1 });
  // Session A connects and syncs
  payload(
    await a.call(
      'platform_connect',
      { platform: 'ctfd', baseUrl, auth: { token: 'ctfd-token-a' } },
      'main',
      'sess-a',
    ),
  );
  const syncedA = payload<{ url?: string; imported: number }>(
    await a.call('platform_sync', {}, 'main', 'sess-a'),
  );
  expect(syncedA.imported).toBe(1);

  // Root workspace must NOT contain ctfd-101! Everything lives under .saturn/sessions/sess-a/assets/
  await expect(access(path.join(root, 'ctfd-101'))).rejects.toThrow();
  await expect(
    access(path.join(root, '.saturn', 'sessions', 'sess-a', 'assets', 'ctfd-101', 'attachments', 'bin101')),
  ).resolves.toBeUndefined();
  await expect(
    access(path.join(root, '.saturn', 'sessions', 'sess-a', 'plugins', 'ctf', 'board.json')),
  ).resolves.toBeUndefined();

  // Session B connects independently without overwriting Session A's board/assets
  payload(
    await a.call(
      'platform_connect',
      { platform: 'ctfd', baseUrl, auth: { token: 'ctfd-token-b' } },
      'main',
      'sess-b',
    ),
  );
  payload(await a.call('platform_sync', {}, 'main', 'sess-b'));
  await a.call('board_init', { title: 'Board B' }, 'main', 'sess-b');

  // Worker lifecycle events route to their session and accumulate token telemetry
  await a.emitWorkerLifecycle({
    phase: 'started',
    runId: 'run-a',
    sessionId: 'sess-a',
    memberId: 'w-a1',
    workSubpath: 'ctfd-101',
  });
  await a.emitWorkerLifecycle({
    phase: 'completed',
    runId: 'run-a',
    sessionId: 'sess-a',
    memberId: 'w-a1',
    workSubpath: 'ctfd-101',
    status: 'completed',
    usage: { inputTokens: 120, outputTokens: 30 },
  });

  const statusA = payload<{ challenges: { id: string; worker?: string; tokens?: number }[] }>(
    await a.call('board_status', { challengeId: 'ctfd-101' }, 'main', 'sess-a'),
  );
  const statusB = payload<{
    metadata: { title: string };
    challenges: { id: string; worker?: string; tokens?: number }[];
  }>(await a.call('board_status', {}, 'main', 'sess-b'));
  expect(statusA.challenges[0]).toMatchObject({ worker: 'w-a1', tokens: 150 });
  expect(statusB.metadata.title).toBe('Board B');
  expect(statusB.challenges[0]?.worker).toBeUndefined();

  // Multi-session WebUI endpoints + SSE anti-buffering headers
  const boardUrl = syncedA.url!;
  const sessListRes = await fetch(`${boardUrl}/api/sessions`);
  expect(sessListRes.status).toBe(200);
  const sessList = (await sessListRes.json()) as { sessions: { id: string }[] };
  expect(sessList.sessions.map((s) => s.id)).toEqual(expect.arrayContaining(['sess-a', 'sess-b']));

  const boardBRes = await fetch(`${boardUrl}/api/board?sessionId=sess-b`);
  expect(((await boardBRes.json()) as { metadata: { title: string }; sessionId: string }).sessionId).toBe(
    'sess-b',
  );

  const sseAc = new AbortController();
  const sseRes = await fetch(`${boardUrl}/api/events?sessionId=sess-a`, { signal: sseAc.signal });
  expect(sseRes.status).toBe(200);
  expect(sseRes.headers.get('x-accel-buffering')).toBe('no');
  expect(sseRes.headers.get('cache-control')).toContain('no-cache');
  sseAc.abort();
});

it('serializes concurrent platform calls per session and per shared account lease pool without PLATFORM_BUSY', async () => {
  const root = await workspace();
  let inFlightStarts = 0;
  let maxConcurrentStarts = 0;
  let releaseFirstStart!: () => void;
  const firstStartEntered = new Promise<void>((resolve) => {
    releaseFirstStart = resolve;
  });
  let unblockFirstStart!: () => void;
  const firstStartGate = new Promise<void>((resolve) => {
    unblockFirstStart = resolve;
  });

  let submitDuringStart = false;
  let startCompleted = false;
  const baseUrl = await mockHttp(async (req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (reqUrl.pathname === '/api/v1/users/me') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return void res.end(JSON.stringify({ success: true, data: { id: 1, name: 'u' } }));
    }
    if (reqUrl.pathname === '/api/v1/challenges') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return void res.end(
        JSON.stringify({
          success: true,
          data: [
            { id: 101, name: 'pwn-1', value: 100, category: 'Pwn' },
            { id: 102, name: 'pwn-2', value: 200, category: 'Pwn' },
          ],
        }),
      );
    }
    if (reqUrl.pathname === '/api/v1/challenges/101' || reqUrl.pathname === '/api/v1/challenges/102') {
      const id = Number(reqUrl.pathname.split('/').pop());
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return void res.end(
        JSON.stringify({
          success: true,
          data: {
            id,
            name: `pwn-${id - 100}`,
            value: 100,
            category: 'Pwn',
            description: 'Container task',
            files: [],
          },
        }),
      );
    }
    if (
      reqUrl.pathname === '/api/v1/challenges/101/container' ||
      reqUrl.pathname === '/api/v1/challenges/102/container'
    ) {
      if (req.method === 'POST') {
        inFlightStarts += 1;
        maxConcurrentStarts = Math.max(maxConcurrentStarts, inFlightStarts);
        if (reqUrl.pathname.includes('/101/')) {
          releaseFirstStart();
          await firstStartGate;
        }
        inFlightStarts -= 1;
        startCompleted = true;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return void res.end(
          JSON.stringify({
            success: true,
            data: { host: '127.0.0.1', port: reqUrl.pathname.includes('/101/') ? 31337 : 31338 },
          }),
        );
      }
      if (req.method === 'DELETE') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return void res.end(JSON.stringify({ success: true, data: {} }));
      }
    }
    if (reqUrl.pathname === '/api/v1/challenges/attempt') {
      if (!startCompleted) submitDuringStart = true;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return void res.end(JSON.stringify({ success: true, data: { status: 'incorrect', message: 'nope' } }));
    }
    res.writeHead(404).end();
  });

  const a = await host(root, {
    max_active_challenges: 4,
    max_remote_instances: 1,
    submit_min_interval_ms: 0,
  });
  for (const sess of ['sess-q1', 'sess-q2']) {
    payload(
      await a.call(
        'platform_connect',
        { platform: 'ctfd', baseUrl, auth: { token: 'shared-account-token' } },
        'main',
        sess,
      ),
    );
    payload(await a.call('platform_sync', {}, 'main', sess));
  }

  // Fire start in sess-q1, concurrent submit in sess-q1 (same session queue), and start in sess-q2 (shared lease pool queue).
  const startQ1 = a.call(
    'platform_instance',
    { challengeId: 'ctfd-101', action: 'start' },
    'main',
    'sess-q1',
  );
  await firstStartEntered;
  const submitQ1 = a.call(
    'platform_submit',
    { challengeId: 'ctfd-102', answer: 'flag{wrong}', confirm: true },
    'main',
    'sess-q1',
  );
  const startQ2 = a.call(
    'platform_instance',
    { challengeId: 'ctfd-102', action: 'start' },
    'main',
    'sess-q2',
  );

  // Give queued calls a tick to settle if queuing had failed fast, then release first start.
  await new Promise((resolve) => setTimeout(resolve, 40));
  unblockFirstStart();

  const [resStart1, resSubmit1, resStart2] = await Promise.all([startQ1, submitQ1, startQ2]);
  expect(maxConcurrentStarts).toBe(1);
  expect(submitDuringStart).toBe(false);
  expect(payload<{ active: boolean }>(resStart1).active).toBe(true);
  expect(payload<{ submitted: boolean; status: string }>(resSubmit1)).toMatchObject({
    submitted: true,
    status: 'incorrect',
  });
  // Second session waits for the lease pool mutex, then cleanly hits REMOTE_QUOTA_EXCEEDED rather than PLATFORM_BUSY or TOCTOU double-start.
  expect(payload<{ status: string; code: string }>(resStart2)).toMatchObject({
    status: 'blocked',
    code: 'REMOTE_QUOTA_EXCEEDED',
  });
});

it('supports ctf_board_register, dispatchCount retryBudgetWarning, 0o600 connection auto-reconnect, and explicit HTTP 451 failure text', async () => {
  const root = await workspace();
  let authHeaders: string[] = [];
  let return451 = false;
  const baseUrl = await mockHttp(async (req, res) => {
    authHeaders.push(String(req.headers.authorization ?? ''));
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (return451) {
      res.writeHead(451, { 'Content-Type': 'text/plain' });
      return void res.end('Unavailable for legal reasons / blocked');
    }
    if (reqUrl.pathname === '/api/v1/users/me') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return void res.end(JSON.stringify({ success: true, data: { id: 1, name: 'u' } }));
    }
    if (reqUrl.pathname === '/api/v1/challenges/attempt') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return void res.end(JSON.stringify({ success: true, data: { status: 'incorrect', message: 'nope' } }));
    }
    if (reqUrl.pathname === '/api/v1/challenges') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return void res.end(
        JSON.stringify({
          success: true,
          data: [{ id: 901 }],
        }),
      );
    }
    if (reqUrl.pathname === '/api/v1/challenges/901') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return void res.end(
        JSON.stringify({
          success: true,
          data: {
            name: 'Remote 901',
            description: 'Remote task 901',
            category: 'Web',
            value: 100,
            files: [],
          },
        }),
      );
    }
    res.writeHead(404).end();
  });

  const a = await host(root, { max_active_challenges: 4, submit_min_interval_ms: 0 });
  const registered = payload<{ registered: number; total: number }>(
    await a.call(
      'board_register',
      {
        challenges: [
          {
            id: 'ext-1',
            title: 'External Challenge 1',
            category: 'Web',
            points: 150,
            workSubpath: 'task_01',
            description: 'CLI benchmark task',
          },
        ],
      },
      'main',
      'sess-ext',
    ),
  );
  expect(registered).toMatchObject({ registered: 1, total: 1 });

  // Ledger and board updates work on externally registered challenges
  payload(
    await a.call(
      'record_fact',
      {
        challengeId: 'ext-1',
        category: 'target',
        confidence: 'verified',
        summary: 'Registered external challenge fact',
        evidence: 'ctfpc9n-cli challenge get ext-1',
      },
      'main',
      'sess-ext',
    ),
  );

  // Dispatch twice across different workers -> retryBudgetWarning triggers at dispatchCount >= 2
  payload(
    await a.call(
      'board_update',
      { challengeId: 'ext-1', status: 'running', worker: 'w1' },
      'main',
      'sess-ext',
    ),
  );
  payload(await a.call('board_update', { challengeId: 'ext-1', status: 'queued' }, 'main', 'sess-ext'));
  payload(
    await a.call(
      'board_update',
      { challengeId: 'ext-1', status: 'running', worker: 'w2' },
      'main',
      'sess-ext',
    ),
  );
  const boardAfter = payload<{
    challenges: Array<{ id: string; dispatchCount?: number; retryBudgetWarning?: boolean }>;
  }>(await a.call('board_status', { challengeId: 'ext-1' }, 'main', 'sess-ext'));
  expect(boardAfter.challenges[0]).toMatchObject({
    id: 'ext-1',
    dispatchCount: 2,
    retryBudgetWarning: true,
  });

  // Connect and persist .connection.json atomically with 0o600, then simulate Host restart
  payload(
    await a.call(
      'platform_connect',
      { platform: 'ctfd', baseUrl, auth: { token: 'persisted-secret-token' } },
      'main',
      'sess-ext',
    ),
  );
  await a.stop();

  const b = await host(root, { max_active_challenges: 4, submit_min_interval_ms: 0 });
  // Without calling platform_connect again, sync & submit auto-reconnect using .connection.json
  const synced = payload<{ total?: number }>(await b.call('platform_sync', {}, 'main', 'sess-ext'));
  expect(synced).toBeTruthy();

  return451 = true;
  const blocked451 = await b.call(
    'platform_submit',
    { challengeId: 'ctfd-901', answer: 'flag{test}', confirm: true },
    'main',
    'sess-ext',
  );
  expect(blocked451).toMatchObject({
    status: 'error',
    error: {
      code: 'PLATFORM_HTTP_ERROR',
      message: expect.stringContaining('do NOT retry'),
    },
  });
  expect(authHeaders.some((h) => h.includes('persisted-secret-token'))).toBe(true);
});
