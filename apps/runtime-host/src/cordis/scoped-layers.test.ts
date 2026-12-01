import { Context } from '@deepseek-ai/cordis';
import type { AgentSessionId } from '@saturn-universe/core';
import { expect, it, vi } from 'vitest';
import { globalScope, onScopedEvent, ScopedLayers, validateContributionScope } from './scoped-layers.js';
import type { ContributionTarget } from './scoped-layers.js';

const session = 's-1' as AgentSessionId;
const worker = { role: 'worker', agentSessionId: session } as const;
const main = { role: 'main' } as const;
const workerScope = { kind: 'role', roles: ['worker'] } as const;
const sessionScope = { kind: 'agentSession', agentSessionId: session } as const;

it('merges stable layer order and restores shadowed values after idempotent deregistration', () => {
  const layers = new ScopedLayers<string>();
  const stopSession = layers.register(sessionScope, 'shared', 'session');
  layers.register(workerScope, 'a-worker', 'worker only');
  layers.register(globalScope, 'z-global', 'global only');
  layers.register(globalScope, 'shared', 'global');
  const stopWorker = layers.register(workerScope, 'shared', 'worker');
  layers.register(sessionScope, 'a-session', 'session only');
  expect(layers.resolve(worker)).toEqual(['session', 'global only', 'worker only', 'session only']);
  expect(layers.resolve({ role: 'worker' })).toEqual(['worker', 'global only', 'worker only']);
  expect(layers.resolve(main)).toEqual(['global', 'global only']);
  stopSession();
  stopWorker();
  layers.register(workerScope, 'shared', 'new worker');
  stopSession();
  stopWorker();
  expect(layers.resolve(worker)).toEqual(['new worker', 'global only', 'worker only', 'session only']);
  expect(layers.agentSessionIds()).toEqual([session]);
});

it('rejects a multi-role collision atomically and removes empty session layers', () => {
  const layers = new ScopedLayers<number>();
  layers.register(workerScope, 'same', 1);
  expect(() => layers.register({ kind: 'role', roles: ['main', 'worker'] }, 'same', 2)).toThrow(
    expect.objectContaining({ code: 'DUPLICATE_SCOPED_CONTRIBUTION' }),
  );
  expect(layers.resolve(main)).toEqual([]);
  expect(layers.resolve(worker)).toEqual([1]);
  const stop = layers.register(sessionScope, 'same', 3);
  expect(() => layers.register(sessionScope, 'same', 4)).toThrow(/already exists/);
  stop();
  expect(layers.agentSessionIds()).toEqual([]);
  expect(layers.resolve(worker)).toEqual([1]);
});

it.each([
  undefined,
  null,
  { kind: 'unknown' },
  { kind: 'role', roles: [] },
  { kind: 'role', roles: ['main', 'invalid'] },
  { kind: 'role', roles: Array(1) },
  { kind: 'agentSession', agentSessionId: '\t ' },
])('rejects invalid contribution scope %j', (scope) => {
  expect(() => validateContributionScope(scope)).toThrow(
    expect.objectContaining({ code: 'INVALID_CONTRIBUTION_SCOPE' }),
  );
});

declare module '@deepseek-ai/cordis' {
  interface Events {
    'saturn/test-scoped'(target: ContributionTarget, event: string): void;
  }
}

it('filters Cordis events by identity and removes observers with their owning fiber', async () => {
  const root = new Context();
  const seeWorker = vi.fn();
  const seeSession = vi.fn();
  const owner = root.plugin((ctx) => {
    const subscribe = (observe: (target: ContributionTarget, event: string) => void) =>
      ctx.on('saturn/test-scoped', observe);
    onScopedEvent(ctx, workerScope, subscribe, seeWorker);
    onScopedEvent(ctx, sessionScope, subscribe, seeSession);
  });
  try {
    await owner.await();
    root.emit('saturn/test-scoped', main, 'main');
    root.emit('saturn/test-scoped', { role: 'worker' }, 'worker');
    root.emit('saturn/test-scoped', worker, 'session');
    expect(seeWorker.mock.calls.map(([event]) => event)).toEqual(['worker', 'session']);
    expect(seeSession.mock.calls.map(([event]) => event)).toEqual(['session']);
    await owner.dispose();
    root.emit('saturn/test-scoped', worker, 'after disposal');
    expect(seeWorker).toHaveBeenCalledTimes(2);
    expect(seeSession).toHaveBeenCalledTimes(1);
  } finally {
    await root.fiber.dispose();
  }
});
