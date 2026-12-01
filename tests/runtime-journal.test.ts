import { expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { transitionRun } from '@saturn-universe/core';
import type {
  CommandId,
  StepId,
  MessageId,
  RunId,
  EventIntent,
  EventPosition,
  EventId,
  SessionId,
} from '@saturn-universe/core';
import { toolHarness } from './fixtures/tool-fixtures.js';
import { runtimeHarness } from './fixtures/runtime-fixtures.js';
import { nativeResponse } from './fixtures/responses-fixtures.js';
import { createRuntimeJournal } from '@saturn-universe/runtime';
import { config, hash } from './fixtures/event-fixtures.js';

it('reports illegal Run transitions with the stable INVALID_TRANSITION runtime error', () => {
  expect(() => transitionRun('completed', 'run.started')).toThrowError(
    expect.objectContaining({ code: 'INVALID_TRANSITION', name: 'RuntimeError' }),
  );
});

it('preserves semantic JSON argument and result fields named id, ordinal or decidedAt in the default hash', async () => {
  const f = await toolHarness();
  try {
    const original = (await f.store.receipt('model-response'))!.events;
    const rebuilt = original.map((event) => ({
      ...event,
      id: randomUUID(),
      occurredAt: f.clock.now(),
      causationId: null,
    })) as unknown as EventIntent[];
    await f.journal.append('model-response', rebuilt);
    for (const key of ['id', 'ordinal', 'decidedAt']) {
      await expect(
        f.journal.append(
          'model-response',
          rebuilt.map((event) =>
            event.type === 'tool.call.requested'
              ? {
                  ...event,
                  payload: {
                    ...event.payload,
                    call: {
                      ...event.payload.call,
                      arguments: { kind: 'json', value: { delta: 1, [key]: 'changed' } },
                    },
                  },
                }
              : event,
          ),
        ),
      ).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    }
    await f.executor.executeBatch(f.input);
    const call = await f.store.toolReader.read(f.toolCalls[0]!.id);
    const command = `attempt:${call.attempts[0]!.id}:complete`;
    const completed = (await f.store.receipt(command))!.events.map((event) => ({
      ...event,
      id: randomUUID(),
      occurredAt: f.clock.now(),
      causationId: null,
    })) as unknown as EventIntent[];
    await f.journal.append(command, completed);
    for (const key of ['id', 'ordinal', 'decidedAt']) {
      await expect(
        f.journal.append(
          command,
          completed.map((event) =>
            event.type === 'tool.call.completed' && event.payload.result.outcome.status === 'success'
              ? {
                  ...event,
                  payload: {
                    ...event.payload,
                    result: {
                      ...event.payload.result,
                      outcome: {
                        ...event.payload.result.outcome,
                        data: { delta: 1, [key]: 'changed' },
                      },
                    },
                  },
                }
              : event,
          ),
        ),
      ).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    }
  } finally {
    await f.close();
  }
});

it('deduplicates default append identity across regenerated Step IDs, ordinals and timestamps while rejecting semantic changes', async () => {
  const f = await toolHarness();
  try {
    const append = (kind: 'runtime' | 'tool' = 'runtime') =>
      f.journal.append(
        'audit-stable-step',
        (ordinal) => [
          f.journal.event('step.started', f.route, {
            step: {
              id: randomUUID() as StepId,
              turnId: f.task.turnId,
              ordinal,
              kind,
              status: 'running',
            },
          }),
        ],
        f.task.turnId,
      );
    const first = await append();
    const head = await f.store.head();
    for (let n = 0; n < 3; n++) {
      f.advance(1000);
      await f.reopen();
      expect((await append()).events.map((event) => event.id)).toEqual(first.events.map((event) => event.id));
      expect(await f.store.head()).toBe(head);
    }
    await expect(append('tool')).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    await expect(
      f.journal.append('audit-stable-step', [
        f.journal.event(
          'step.started',
          { ...f.route, runId: 'different-run' as RunId },
          {
            step: {
              id: randomUUID() as StepId,
              turnId: f.task.turnId,
              ordinal: 2,
              kind: 'runtime',
              status: 'running',
            },
          },
        ),
      ]),
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
  } finally {
    await f.close();
  }
});

it('ignores generated settlement IDs but strictly compares outcome errors and text', async () => {
  const f = await toolHarness();
  try {
    const original = f.toolCalls[0]!;
    const append = (text = 'rejected', count = 1, startedAt = 'user-time') =>
      f.journal.append('audit-settle', [
        f.journal.event('tool.call.settled', f.route, {
          message: {
            id: randomUUID() as MessageId,
            agentSessionId: f.route.agentSessionId,
            runId: f.task.runId,
            turnId: f.task.turnId,
            role: 'tool',
            result: {
              toolCallId: original.id,
              effect: 'none',
              outcome: {
                status: 'error',
                error: { code: `INVALID_${count}`, message: text + startedAt, retryable: false },
              },
            },
          },
        }),
      ]);
    await append();
    const head = await f.store.head();
    await f.reopen();
    await append();
    expect(await f.store.head()).toBe(head);
    await expect(append('changed')).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    await expect(append('rejected', 2)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    await expect(append('rejected', 1, 'changed-time')).rejects.toMatchObject({
      code: 'IDEMPOTENCY_CONFLICT',
    });
  } finally {
    await f.close();
  }
});

it('does not normalize explicit user command identities', async () => {
  const f = await toolHarness();
  try {
    const journal = f.journal;
    const command = { type: 'audit-explicit', input: { id: randomUUID(), decidedAt: f.clock.now() } };
    const events = [
      journal.event('step.started', f.route, {
        step: {
          id: randomUUID() as StepId,
          turnId: f.task.turnId,
          ordinal: 2,
          kind: 'runtime',
          status: 'running',
        },
      }),
    ];
    await journal.append('audit-explicit', events, undefined, command);
    await expect(
      journal.append('audit-explicit', events, undefined, {
        ...command,
        input: { ...command.input, decidedAt: '2026-11-11T00:00:00Z' },
      }),
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    await expect(
      journal.append('audit-explicit', events, undefined, {
        ...command,
        input: { ...command.input, id: randomUUID() },
      }),
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
  } finally {
    await f.close();
  }
});

it('strictly hashes explicit approval decisions, including the caller supplied decidedAt', async () => {
  const f = await toolHarness({
    policy: {
      async evaluate() {
        return { decision: 'ask', reason: 'audit' };
      },
    },
  });
  try {
    await f.executor.executeBatch(f.input);
    const call = await f.store.toolReader.read(f.toolCalls[0]!.id);
    const decision = {
      approvalId: call.approval!.request.approvalId,
      toolCallId: call.call.id,
      approved: true,
      decidedBy: 'user',
      decidedAt: f.clock.now(),
      reason: 'approved',
    };
    const commandId = randomUUID() as CommandId;
    await f.executor.resolveApproval(decision, commandId);
    await f.reopen();
    await f.executor.resolveApproval(decision, commandId);
    f.advance(1000);
    await expect(
      f.executor.resolveApproval({ ...decision, decidedAt: f.clock.now() }, commandId),
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
  } finally {
    await f.close();
  }
});

it('associates failed model and Step facts with the Turn before assigning its terminal cause', async () => {
  const f = await runtimeHarness({
    model: () => ({ status: 401, text: '{"error":{"code":"invalid_api_key"}}' }),
  });
  try {
    await f.runtime.loop.drive(f.task.runId, new AbortController().signal);
    const events = await f.store.readForRuns([f.task.runId], []);
    const model = events.find((event) => event.type === 'model.failed')!;
    const step = events.find((event) => event.type === 'step.failed')!;
    const turn = events.find((event) => event.type === 'turn.failed')!;
    expect(step.metadata.causationId).toBe(model.id);
    expect(turn.metadata.causationId).toBe(step.id);
    const digest = (await f.store.snapshot()).state;
    await f.store.rebuild();
    expect((await f.store.snapshot()).state).toEqual(digest);
  } finally {
    await f.close();
  }
});

it('preserves separate Step facts within the same Turn', async () => {
  const f = await runtimeHarness({ model: () => ({ response: nativeResponse() }) });
  try {
    const { route } = await f.environment.load(f.task.runId);
    const steps = [randomUUID(), randomUUID()] as StepId[];
    const start = await f.runtime.journal.append('audit-start', [
      f.runtime.journal.event(
        'run.started',
        { kind: 'run', workspaceId: route.workspaceId, sessionId: route.sessionId, runId: route.runId },
        { startedAt: f.clock.now() },
      ),
      f.runtime.journal.event('turn.started', route, { turnId: f.task.turnId, startedAt: f.clock.now() }),
    ]);
    expect(start.events).toHaveLength(2);
    for (const id of steps)
      await f.runtime.journal.append(
        `step:${id}`,
        (ordinal) => [
          f.runtime.journal.event('step.started', route, {
            step: { id, turnId: f.task.turnId, ordinal, kind: 'runtime', status: 'running' },
          }),
        ],
        f.task.turnId,
      );
    const { CausationIndex } = await import('../packages/runtime/src/journal.js');
    const index = new CausationIndex();
    for (const event of await f.store.readForRuns([f.task.runId], [])) index.add(event);
    expect(
      [...index.facts.values()].filter((fact) => fact.type === 'step.started').map((fact) => fact.stepId),
    ).toEqual(steps);
  } finally {
    await f.close();
  }
});

it('performs 1000 real SQLite appends with one full Run read and detects external tail commits', async () => {
  const f = await runtimeHarness({ config: { ...config, limits: { ...config.limits, maxSteps: 2000 } } });
  let fullReads = 0,
    nonEmptyTails = 0;
  const reader = {
    ...f.store,
    async readJournalAppendSnapshot(...args: Parameters<typeof f.store.readJournalAppendSnapshot>) {
      const snapshot = await f.store.readJournalAppendSnapshot(...args);
      fullReads += args[1].filter(({ after }) => after === undefined).length;
      nonEmptyTails += snapshot.tails.filter(
        ({ events }, index) => args[1][index]?.after && events.length,
      ).length;
      return snapshot;
    },
  };
  const journal = createRuntimeJournal({ ...f.runtime.deps, reader });
  try {
    const { route } = await f.environment.load(f.task.runId);
    await journal.append('start', [
      journal.event(
        'run.started',
        { kind: 'run', workspaceId: route.workspaceId, sessionId: route.sessionId, runId: route.runId },
        { startedAt: f.clock.now() },
      ),
      journal.event('turn.started', route, { turnId: f.task.turnId, startedAt: f.clock.now() }),
    ]);
    for (let index = 0; index < 1000; index++)
      await journal.append(
        `step:${index}`,
        (ordinal) => [
          journal.event('step.started', route, {
            step: {
              id: randomUUID() as StepId,
              turnId: f.task.turnId,
              ordinal,
              kind: 'runtime',
              status: 'running',
            },
          }),
        ],
        f.task.turnId,
      );
    expect(fullReads).toBe(1);
    expect(nonEmptyTails).toBe(0);
    expect(await f.store.nextStepOrdinal(f.task.turnId)).toBe(1001);
    await f.runtime.journal.append(
      'external',
      (ordinal) => [
        f.runtime.journal.event('step.started', route, {
          step: {
            id: randomUUID() as StepId,
            turnId: f.task.turnId,
            ordinal,
            kind: 'runtime',
            status: 'running',
          },
        }),
      ],
      f.task.turnId,
    );
    await journal.append(
      'after-external',
      (ordinal) => [
        journal.event('step.started', route, {
          step: {
            id: randomUUID() as StepId,
            turnId: f.task.turnId,
            ordinal,
            kind: 'runtime',
            status: 'running',
          },
        }),
      ],
      f.task.turnId,
    );
    expect(fullReads).toBe(1);
    expect(nonEmptyTails).toBe(1);
    const before = (await f.store.snapshot()).state;
    expect((await f.store.rebuild()).digest).toBe(hash(before));
    await f.runtime.loop.cancel(f.task.runId, randomUUID() as CommandId, 'test complete');
    expect((await f.store.stateReader.run(f.task.runId)).status).toBe('cancelled');
  } finally {
    await f.close();
  }
}, 60000);

it('finds an external Turn failure on a reused agent stream before a run-only append', async () => {
  const f = await runtimeHarness();
  try {
    const previous = (await f.environment.load(f.task.runId)).route;
    await f.runtime.loop.cancel(f.task.runId, randomUUID() as CommandId, 'release main session');
    const task = await f.submit();
    const { route } = await f.environment.load(task.runId);
    expect(route.agentSessionId).toBe(previous.agentSessionId);
    const scope = {
      kind: 'run' as const,
      workspaceId: route.workspaceId,
      sessionId: route.sessionId,
      runId: task.runId,
    };
    const journal = createRuntimeJournal(f.runtime.deps);
    await journal.append('start-with-journal', [
      journal.event('run.started', scope, { startedAt: f.clock.now() }),
      journal.event('turn.started', route, { turnId: task.turnId, startedAt: f.clock.now() }),
    ]);
    const error = { code: 'LIMIT', message: 'test', retryable: false };
    const usage = (await f.store.stateReader.run(task.runId)).chargedUsage;
    const external = await f.runtime.journal.append('external-turn-failure', [
      f.runtime.journal.event('turn.failed', route, { turnId: task.turnId, error, usage }),
    ]);
    const result = await journal.append('finish-run-only', [
      journal.event('run.failed', scope, { error, usage }),
    ]);
    expect(result.events[0]?.metadata.causationId).toBe(external.events[0]?.id);
  } finally {
    await f.close();
  }
});

it('uses the warmed causal indexes for two runs in one batch', async () => {
  const f = await runtimeHarness();
  try {
    const { workspaceId } = (await f.environment.load(f.task.runId)).route;
    const otherSession = (await f.runtime.handler.handle(randomUUID() as CommandId, {
      type: 'session.create',
      workspaceId,
      title: 'Second session',
    })) as { sessionId: SessionId };
    const other = await f.runtime.loop.submit({
      commandId: randomUUID() as CommandId,
      workspaceId,
      sessionId: otherSession.sessionId,
      content: [{ type: 'text', text: 'Second run' }],
      config,
    });
    const tasks = [f.task, other];
    const routes = await Promise.all(tasks.map(async ({ runId }) => (await f.environment.load(runId)).route));
    const expectedCauses = await Promise.all(
      tasks.map(
        async ({ runId }) =>
          (await f.store.readForRuns([runId], [])).find(({ type }) => type === 'turn.queued')!.id,
      ),
    );
    const separateRunReads: RunId[] = [];
    const snapshots: Awaited<ReturnType<typeof f.store.readJournalAppendSnapshot>>[] = [];
    const reader = {
      ...f.store,
      async readJournalAppendSnapshot(...args: Parameters<typeof f.store.readJournalAppendSnapshot>) {
        const snapshot = await f.store.readJournalAppendSnapshot(...args);
        snapshots.push(snapshot);
        return snapshot;
      },
      async readForRuns(runIds: readonly RunId[], ids: readonly EventId[], after?: EventPosition) {
        separateRunReads.push(...runIds);
        return f.store.readForRuns(runIds, ids, after);
      },
    };
    const journal = createRuntimeJournal({ ...f.runtime.deps, reader });
    await journal.append(
      'start-both-runs',
      routes.map(({ workspaceId, sessionId, runId }) =>
        journal.event(
          'run.started',
          { kind: 'run', workspaceId, sessionId, runId },
          { startedAt: f.clock.now() },
        ),
      ),
    );
    separateRunReads.length = 0;
    const receipt = await journal.append(
      'start-both-turns',
      routes.map((route, index) =>
        journal.event('turn.started', route, { turnId: tasks[index]!.turnId, startedAt: f.clock.now() }),
      ),
    );
    expect(receipt.events.map(({ metadata }) => metadata.causationId)).toEqual(expectedCauses);
    expect(separateRunReads).toEqual([]);
    expect(snapshots).toHaveLength(2);
    expect(snapshots[1]?.expected).toHaveLength(4);
    expect(snapshots[1]?.tails).toEqual(tasks.map(({ runId }) => ({ runId, events: [] })));
  } finally {
    await f.close();
  }
});

it.each(['ordinal read', 'append snapshot'] as const)(
  'reports a version conflict after the %s and reloads on retry',
  async (phase) => {
    const f = await runtimeHarness();
    try {
      const { route } = await f.environment.load(f.task.runId);
      const appendStep = (journal: typeof f.runtime.journal, command: string, stepId: StepId) =>
        journal.append(
          command,
          (ordinal) => [
            journal.event('step.started', route, {
              step: { id: stepId, turnId: f.task.turnId, ordinal, kind: 'runtime', status: 'running' },
            }),
          ],
          f.task.turnId,
        );
      let changeStream = false;
      async function appendCompetingStep(at: typeof phase) {
        if (!changeStream || phase !== at) return;
        changeStream = false;
        await appendStep(f.runtime.journal, 'race-step', randomUUID() as StepId);
      }
      const reader = {
        ...f.store,
        async nextStepOrdinal(...args: Parameters<typeof f.store.nextStepOrdinal>) {
          const ordinal = await f.store.nextStepOrdinal(...args);
          await appendCompetingStep('ordinal read');
          return ordinal;
        },
        async readJournalAppendSnapshot(...args: Parameters<typeof f.store.readJournalAppendSnapshot>) {
          const snapshot = await f.store.readJournalAppendSnapshot(...args);
          await appendCompetingStep('append snapshot');
          return snapshot;
        },
      };
      const journal = createRuntimeJournal({ ...f.runtime.deps, reader });
      await journal.append('start', [
        journal.event(
          'run.started',
          { kind: 'run', workspaceId: route.workspaceId, sessionId: route.sessionId, runId: route.runId },
          { startedAt: f.clock.now() },
        ),
        journal.event('turn.started', route, { turnId: f.task.turnId, startedAt: f.clock.now() }),
      ]);
      const stepId = randomUUID() as StepId;
      changeStream = true;
      await expect(appendStep(journal, 'retry-step', stepId)).rejects.toMatchObject({
        code: 'VERSION_CONFLICT',
      });
      expect(await f.store.receipt('retry-step')).toBeNull();
      const retry = await appendStep(journal, 'retry-step', stepId);
      expect(retry.events).toMatchObject([
        { type: 'step.started', payload: { step: { id: stepId, ordinal: 2 } } },
      ]);
    } finally {
      await f.close();
    }
  },
);

it('deduplicates an identical append committed before the losing journal reads its snapshot', async () => {
  const f = await runtimeHarness();
  try {
    const { route } = await f.environment.load(f.task.runId);
    await f.runtime.journal.append('start', [
      f.runtime.journal.event(
        'run.started',
        { kind: 'run', workspaceId: route.workspaceId, sessionId: route.sessionId, runId: route.runId },
        { startedAt: f.clock.now() },
      ),
      f.runtime.journal.event('turn.started', route, { turnId: f.task.turnId, startedAt: f.clock.now() }),
    ]);
    const stepId = randomUUID() as StepId;
    const append = (journal: typeof f.runtime.journal) =>
      journal.append(
        'contended-step',
        (ordinal) => [
          journal.event('step.started', route, {
            step: { id: stepId, ordinal, turnId: f.task.turnId, kind: 'runtime', status: 'running' },
          }),
        ],
        f.task.turnId,
      );
    const reader = {
      ...f.store,
      async readJournalAppendSnapshot(...args: Parameters<typeof f.store.readJournalAppendSnapshot>) {
        await append(f.runtime.journal);
        return f.store.readJournalAppendSnapshot(...args);
      },
    };
    const receipt = await append(createRuntimeJournal({ ...f.runtime.deps, reader }));
    expect(receipt.deduplicated).toBe(true);
    expect(receipt.events).toMatchObject([
      { type: 'step.started', payload: { step: { id: stepId, ordinal: 1 } } },
    ]);
    expect(await f.store.nextStepOrdinal(f.task.turnId)).toBe(2);
  } finally {
    await f.close();
  }
});

it('releases the journal cache at a durable terminal boundary without invoking the Provider', async () => {
  const f = await runtimeHarness();
  let fullReads = 0;
  const reader = {
    ...f.store,
    async readJournalAppendSnapshot(...args: Parameters<typeof f.store.readJournalAppendSnapshot>) {
      fullReads += args[1].filter(({ after }) => after === undefined).length;
      return f.store.readJournalAppendSnapshot(...args);
    },
  };
  const journal = createRuntimeJournal({ ...f.runtime.deps, reader });
  try {
    const { route } = await f.environment.load(f.task.runId);
    const scope = {
      kind: 'run' as const,
      workspaceId: route.workspaceId,
      sessionId: route.sessionId,
      runId: route.runId,
    };
    const usage = (await f.store.stateReader.run(f.task.runId)).chargedUsage;
    await journal.append('audit-cancel', [
      journal.event('run.cancel_requested', scope, { reason: 'audit' }),
      journal.event('turn.interrupted', route, {
        turnId: f.task.turnId,
        reason: 'cancelled',
        usage,
        unresolvedCallIds: [],
      }),
      journal.event('run.cancelled', scope, { reason: 'audit', unresolvedCallIds: [] }),
    ]);
    expect(fullReads).toBe(1);
    const through = await f.store.head();
    expect((await f.store.stateReader.run(f.task.runId)).status).toBe('cancelled');
    // A rejected post-terminal append still loads causal facts before projection validation.
    await expect(
      journal.append('audit-invalid-start', [
        journal.event('run.started', scope, { startedAt: f.clock.now() }),
      ]),
    ).rejects.toThrow();
    expect(fullReads).toBe(2);
    expect(await f.store.head()).toBe(through);
    expect(f.fixture.requests).toHaveLength(0);
  } finally {
    await f.close();
  }
});
