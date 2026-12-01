import { expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import type {
  AgentExecutionScope,
  AgentId,
  AgentSessionId,
  MessageId,
  ModelRequest,
  StepId,
  ToolBinding,
  ToolBatchInput,
  ToolCall,
  ToolObservation,
  TurnId,
} from '@saturn-universe/core';
import { slimModelRequest } from '@saturn-universe/core';
import {
  createBuiltinProviders,
  createContextComposer,
  createHistoryBuilder,
} from '@saturn-universe/context';
import { responsesCodecs } from '@saturn-universe/model';
import { createToolExecutor, Registry } from '@saturn-universe/tools';
import { toolHarness } from './fixtures/tool-fixtures.js';
import { config, hash } from './fixtures/event-fixtures.js';
import { invocation } from './fixtures/responses-fixtures.js';
import { decodeStoredRuntimeEvent } from '../packages/storage/src/validation.js';

const definition: ToolBinding['definition'] = {
  name: 'controlled_process',
  version: '1',
  description: 'Controlled process cleanup',
  inputSchema: { type: 'object' },
  source: { kind: 'builtin' },
  effects: 'non_idempotent_write',
  supportsIdempotencyKey: false,
  supportsReconcile: false,
  concurrency: 'serial_per_run',
  timeoutMs: 30,
  abortGraceMs: 200,
};
const quiet = { info() {}, error() {} };
const calls = [{ name: definition.name, args: '{}' }];
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
function stopped(code = 'TIMEOUT'): ToolObservation {
  return {
    effect: 'applied',
    outcome: {
      status: 'error',
      error: { code, message: 'Process stopped with a known effect', retryable: true },
      data: { stdout: 'partial output', stderr: '', stopped: true },
    },
  };
}

it('settles a timed-out tool after confirmed cleanup, keeps output and closes model history', async () => {
  let effects = 0;
  let abortReason: unknown;
  const f = await toolHarness({
    calls,
    logger: quiet,
    bindings: [
      {
        definition,
        handler: {
          async invoke(_value, context) {
            effects++;
            await new Promise<void>((resolve) =>
              context.signal.addEventListener(
                'abort',
                () => {
                  abortReason = context.signal.reason;
                  setTimeout(resolve, 10);
                },
                { once: true },
              ),
            );
            return stopped();
          },
        },
      },
    ],
  });
  try {
    expect(await f.executor.executeBatch(f.input)).toMatchObject({ status: 'settled' });
    expect(abortReason).toMatchObject({ name: 'TimeoutError' });
    expect(await f.store.toolReader.read(f.toolCalls[0]!.id)).toMatchObject({
      status: 'settled',
      attempts: [{ number: 1 }],
      result: {
        effect: 'applied',
        outcome: { status: 'error', error: { code: 'TIMEOUT' }, data: { stdout: 'partial output' } },
      },
    });
    expect((await f.store.surfaceReader.read(f.route.agentSessionId)).groups[0]!.complete).toBe(true);
    expect((await f.store.stateReader.run(f.task.runId)).status).toBe('running');
    const events = await f.store.readForRuns([f.task.runId], []);
    const requested = events.find((event) => event.type === 'tool.call.requested')!;
    expect(() => decodeStoredRuntimeEvent(requested)).not.toThrow();
    const { abortGraceMs: _grace, ...olderDefinition } = definition;
    for (const allowed of [
      olderDefinition,
      { ...definition, abortGraceMs: 0 },
      { ...definition, abortGraceMs: 5000 },
    ])
      expect(() =>
        decodeStoredRuntimeEvent({ ...requested, payload: { ...requested.payload, definition: allowed } }),
      ).not.toThrow();
    for (const [abortGraceMs, message] of [
      [-1, 'invalid integer count/limit'],
      [1.5, 'invalid integer count/limit'],
      [5001, 'tool abort grace exceeds cleanup limit'],
    ] as const)
      expect(() =>
        decodeStoredRuntimeEvent({
          ...requested,
          payload: { ...requested.payload, definition: { ...definition, abortGraceMs } },
        }),
      ).toThrowError(expect.objectContaining({ code: 'INVALID_COMMAND', message }));
    await f.reopen();
    expect(await f.executor.recover(f.input)).toMatchObject({ status: 'settled' });
    expect(effects).toBe(1);
  } finally {
    await f.close();
  }
});

for (const mode of [
  'no grace',
  'grace expires',
  'cleanup throws',
  'cleanup unknown',
  'invalid cleanup',
] as const)
  it(`preserves unknown-outcome protection when ${mode}`, async () => {
    let effects = 0;
    const { abortGraceMs: _grace, ...withoutGrace } = definition;
    const binding: ToolBinding = {
      definition: mode === 'no grace' ? withoutGrace : { ...definition, abortGraceMs: 15 },
      handler: {
        async invoke(_value, context) {
          effects++;
          await new Promise<void>((resolve) =>
            context.signal.addEventListener('abort', () => resolve(), { once: true }),
          );
          if (mode === 'cleanup throws') throw new Error('cleanup could not prove termination');
          if (mode === 'cleanup unknown') return { ...stopped(), effect: 'unknown' };
          if (mode === 'invalid cleanup') return { ...stopped(), unexpected: true } as ToolObservation;
          await delay(45);
          return stopped();
        },
      },
    };
    const f = await toolHarness({ bindings: [binding], calls, logger: quiet });
    try {
      expect(await f.executor.executeBatch(f.input)).toMatchObject({
        status: 'paused',
        reason: 'tool_outcome_unknown',
      });
      await delay(60);
      expect(await f.store.toolReader.read(f.toolCalls[0]!.id)).toMatchObject({
        status: 'outcome_unknown',
        attempts: [{ number: 1 }],
      });
      await f.executor.recover(f.input);
      expect(effects).toBe(1);
    } finally {
      await f.close();
    }
  });

it('settles cancellation cleanup once while preserving the cancelled batch result', async () => {
  let started!: () => void;
  const entered = new Promise<void>((resolve) => {
    started = resolve;
  });
  let effects = 0;
  const f = await toolHarness({
    calls,
    logger: quiet,
    bindings: [
      {
        definition: { ...definition, timeoutMs: 5000 },
        handler: {
          async invoke(_value, context) {
            effects++;
            started();
            await new Promise<void>((resolve) =>
              context.signal.addEventListener('abort', () => setTimeout(resolve, 10), { once: true }),
            );
            expect(context.signal.reason).toMatchObject({ name: 'AbortError' });
            return stopped('CANCELLED');
          },
        },
      },
    ],
  });
  try {
    const work = f.executor.executeBatch(f.input);
    await entered;
    await f.journal.append('cancel', [
      f.journal.event('run.cancel_requested', f.runScope, { reason: 'test cancellation' }),
    ]);
    f.controller.abort();
    expect(await work).toEqual({ status: 'cancelled', unresolvedCallIds: [] });
    expect(await f.store.toolReader.read(f.toolCalls[0]!.id)).toMatchObject({
      status: 'settled',
      result: { effect: 'applied', outcome: { error: { code: 'CANCELLED' } } },
    });
    await f.executor.recover(f.input);
    expect(effects).toBe(1);
  } finally {
    await f.close();
  }
});

it('uses cleanup only to settle the existing attempt without extending the Run deadline', async () => {
  let advance: () => void = () => {};
  const invoked: number[] = [];
  const f = await toolHarness({
    calls: [0, 1].map((index) => ({ name: definition.name, args: JSON.stringify({ index }) })),
    config: { ...config, limits: { ...config.limits, wallTimeMs: 30 } },
    logger: quiet,
    bindings: [
      {
        definition: { ...definition, timeoutMs: 5000 },
        handler: {
          async invoke(value, context) {
            invoked.push((value as { index: number }).index);
            await new Promise<void>((resolve) =>
              context.signal.addEventListener('abort', () => resolve(), { once: true }),
            );
            advance();
            await delay(10);
            return stopped();
          },
        },
      },
    ],
  });
  try {
    advance = () => f.advance(31);
    const deadline = (await f.store.stateReader.run(f.task.runId)).deadlineAt;
    expect(await f.executor.executeBatch(f.input)).toMatchObject({
      status: 'interrupted',
      reason: 'timeout',
    });
    expect(invoked).toEqual([0]);
    expect((await f.store.stateReader.run(f.task.runId)).deadlineAt).toBe(deadline);
    expect(await f.store.toolReader.read(f.toolCalls[0]!.id)).toMatchObject({
      status: 'settled',
      result: { effect: 'applied' },
    });
    expect((await f.store.toolReader.read(f.toolCalls[1]!.id)).attempts).toHaveLength(0);
  } finally {
    await f.close();
  }
});

it('preserves a cancellation received during timeout cleanup', async () => {
  let cleanupStarted!: () => void;
  const cleaning = new Promise<void>((resolve) => {
    cleanupStarted = resolve;
  });
  let finishCleanup!: () => void;
  const cleaned = new Promise<void>((resolve) => {
    finishCleanup = resolve;
  });
  const f = await toolHarness({
    calls,
    logger: quiet,
    bindings: [
      {
        definition,
        handler: {
          async invoke(_value, context) {
            await new Promise<void>((resolve) =>
              context.signal.addEventListener('abort', () => resolve(), { once: true }),
            );
            cleanupStarted();
            await cleaned;
            return stopped();
          },
        },
      },
    ],
  });
  try {
    const work = f.executor.executeBatch(f.input);
    await cleaning;
    await f.journal.append('cancel-during-cleanup', [
      f.journal.event('run.cancel_requested', f.runScope, { reason: 'cancel during timeout cleanup' }),
    ]);
    f.controller.abort();
    finishCleanup();
    expect(await work).toEqual({ status: 'cancelled', unresolvedCallIds: [] });
    expect(await f.store.toolReader.read(f.toolCalls[0]!.id)).toMatchObject({
      status: 'settled',
      attempts: [{ number: 1 }],
      result: { effect: 'applied', outcome: { error: { code: 'TIMEOUT' } } },
    });
  } finally {
    finishCleanup();
    await f.close();
  }
});

it('bounds abort grace in registrations and frozen snapshots while accepting older definitions', async () => {
  const handler: ToolBinding['handler'] = {
    async invoke() {
      return stopped();
    },
  };
  for (const abortGraceMs of [-1, 5001, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    const registry = new Registry();
    expect(() => registry.register({ ...definition, abortGraceMs }, handler)).toThrow();
    await expect(
      registry.snapshot({
        ...config,
        toolSnapshot: { version: config.toolSetVersion, definitions: [{ ...definition, abortGraceMs }] },
      }),
    ).rejects.toMatchObject({ code: 'TOOL_CONFIG' });
  }
  const { abortGraceMs: _grace, ...older } = definition;
  for (const allowed of [older, { ...definition, abortGraceMs: 0 }, { ...definition, abortGraceMs: 5000 }]) {
    const registry = new Registry();
    expect(() => registry.register(allowed, handler)).not.toThrow();
    const snapshot = await registry.snapshot(config);
    expect(snapshot.definitions).toEqual([allowed]);
    await expect(registry.snapshot({ ...config, toolSnapshot: snapshot })).resolves.toEqual(snapshot);
  }
});

it('runs serial_per_run tools concurrently across isolated agents while serializing shared-host agents', async () => {
  const activeCountByMode: Record<'isolated' | 'shared', number> = { isolated: 0, shared: 0 };
  const maxConcurrentByMode: Record<'isolated' | 'shared', number> = { isolated: 0, shared: 0 };
  let releaseGate!: () => void;
  const bothEntered = new Promise<void>((resolve) => {
    releaseGate = resolve;
  });

  const makeRunner = async (mode: 'isolated' | 'shared') => {
    let callsEntered = 0;
    const binding: ToolBinding = {
      definition: { ...definition, name: `serial_probe_${mode}`, timeoutMs: 5000 },
      handler: {
        async invoke() {
          callsEntered += 1;
          activeCountByMode[mode] += 1;
          maxConcurrentByMode[mode] = Math.max(maxConcurrentByMode[mode], activeCountByMode[mode]);
          if (mode === 'isolated' && callsEntered === 2) releaseGate();
          await (mode === 'isolated' ? Promise.race([bothEntered, delay(200)]) : delay(25));
          activeCountByMode[mode] -= 1;
          return {
            effect: 'applied',
            outcome: { status: 'success', content: [{ type: 'text', text: 'ok' }] },
          };
        },
      },
    };
    const f = await toolHarness({
      config,
      bindings: [binding],
      calls: [{ name: binding.definition.name, args: '{}' }],
      logger: quiet,
    });
    const workerAgentId = randomUUID() as AgentId;
    const workerSessionId = randomUUID() as AgentSessionId;
    const workerTurnId = randomUUID() as TurnId;
    const workerInputMsgId = randomUUID() as MessageId;
    const workerAssistantMsgId = randomUUID() as MessageId;
    const route2: AgentExecutionScope = {
      ...f.route,
      agentId: workerAgentId,
      agentSessionId: workerSessionId,
    };
    const nowIso = f.clock.now();
    await f.journal.append(`worker2:${workerSessionId}`, [
      f.journal.event(
        'agent.created',
        { kind: 'workspace', workspaceId: f.route.workspaceId },
        {
          agent: {
            id: workerAgentId,
            workspaceId: f.route.workspaceId,
            role: 'worker',
            defaultScope: 'run',
            modeRef: config.modeRef,
            createdAt: nowIso,
          },
        },
      ),
      f.journal.event('agent_session.created', route2, {
        agentSession: {
          id: workerSessionId,
          workspaceId: f.route.workspaceId,
          agentId: workerAgentId,
          owner: { scope: 'run', sessionId: f.route.sessionId, runId: f.task.runId },
          status: 'open',
          createdAt: nowIso,
        },
      }),
      f.journal.event('run.agent.attached', f.runScope, {
        membership: {
          runId: f.task.runId,
          agentId: workerAgentId,
          agentSessionId: workerSessionId,
          role: 'worker',
          config,
        },
      }),
      f.journal.event('turn.queued', route2, {
        turnId: workerTurnId,
        inputMessageId: workerInputMsgId,
        ordinal: 1,
      }),
      f.journal.event('message.user.added', route2, {
        message: {
          id: workerInputMsgId,
          agentSessionId: workerSessionId,
          runId: f.task.runId,
          turnId: workerTurnId,
          role: 'user',
          content: [{ type: 'text', text: 'Run worker tool' }],
        },
      }),
      f.journal.event('turn.started', route2, { turnId: workerTurnId, startedAt: nowIso }),
    ]);
    const composer2 = createContextComposer({
      reader: f.store.contextReader,
      describe: f.model.gateway,
      hash,
      builder: createHistoryBuilder({
        hash,
        codecs: responsesCodecs,
        counter: {
          async estimate() {
            return { inputTokens: 20, accuracy: 'conservative_estimate' };
          },
        },
      }),
      providers: createBuiltinProviders(await f.registry.specs(config)),
      desiredOutputTokens: 100,
    });
    const assembly2 = await composer2.assemble({
      ...route2,
      turnId: workerTurnId,
      config,
      signal: new AbortController().signal,
    });
    const request2: ModelRequest = {
      ...f.model.request,
      id: randomUUID() as ModelRequest['id'],
      callGroupId: randomUUID(),
      runId: f.task.runId,
      turnId: workerTurnId,
      agentSessionId: workerSessionId,
      binding: assembly2.binding,
      messages: assembly2.messages,
      responses: assembly2.responses,
      tools: assembly2.tools,
      context: {
        surfaceSeq: assembly2.surfaceSeq,
        selectedMessageIds: assembly2.selectedMessageIds,
        assemblyHash: assembly2.assemblyHash,
        providerVersions: assembly2.providerVersions,
      },
    };
    const stepId2 = randomUUID() as StepId;
    await f.journal.append(
      `worker2-model-start:${workerSessionId}`,
      (ordinal) => [
        f.journal.event('step.started', route2, {
          step: { id: stepId2, turnId: workerTurnId, ordinal, kind: 'model', status: 'running' },
        }),
        f.journal.event('model.requested', route2, { stepId: stepId2, request: slimModelRequest(request2) }),
      ],
      workerTurnId,
    );
    const response2 = await f.model.gateway.execute(request2, invocation());
    const workerCall: ToolCall = {
      id: randomUUID() as ToolCall['id'],
      assistantMessageId: workerAssistantMsgId,
      providerCallId: response2.toolCalls[0]?.providerCallId ?? 'call_worker2',
      callIndex: 0,
      toolName: binding.definition.name,
      toolVersion: binding.definition.version,
      arguments: { kind: 'json', value: {} },
    };
    await f.journal.append(`worker2-model-resp:${workerSessionId}`, [
      f.journal.event('model.responded', route2, { stepId: stepId2, response: response2 }),
      f.journal.event('message.assistant.added', route2, {
        requestId: request2.id,
        message: {
          id: workerAssistantMsgId,
          agentSessionId: workerSessionId,
          runId: f.task.runId,
          turnId: workerTurnId,
          role: 'assistant',
          content: response2.content,
          toolCalls: [workerCall],
        },
      }),
      f.journal.event('tool.call.requested', route2, {
        turnId: workerTurnId,
        call: workerCall,
        executionKey: `saturn:${f.route.workspaceId}:${workerCall.id}`,
        policyVersion: config.policyVersion,
        definition: binding.definition,
      }),
      f.journal.event('step.completed', route2, { stepId: stepId2 }),
    ]);
    const waitingCalls: string[] = [];
    const customExecutor = createToolExecutor({
      logger: quiet,
      registry: f.registry,
      reader: f.store.toolReader,
      state: f.store.stateReader,
      environment: {
        async load(runId, agentSessionId) {
          const base = await f.environment.load(runId, agentSessionId);
          return {
            ...base,
            ...(agentSessionId === workerSessionId ? { route: route2 } : {}),
            config: {
              ...base.config,
              team: {
                concurrency: 2,
                members: [{ id: 'w1', parent: 'main', task: 'W1' }],
              },
            },
          };
        },
      },
      journal: f.journal,
      policy: { evaluate: async () => ({ decision: 'allow' }) },
      isAgentIsolated: () => mode === 'isolated',
      clock: f.clock,
      hash,
      id: randomUUID,
      instanceId: 'test-instance',
      epoch: 1,
    });
    try {
      const batchInput1: ToolBatchInput = {
        ...f.input,
        onToolWaiting: (name) => waitingCalls.push(name),
      };
      // Simulate second worker session on the same run hitting the executor concurrently.
      const batchInput2: ToolBatchInput = {
        runId: f.task.runId,
        turnId: workerTurnId,
        agentSessionId: workerSessionId,
        assistantMessageId: workerAssistantMsgId,
        signal: f.input.signal,
        onToolWaiting: (name) => waitingCalls.push(name),
      };
      const res = await Promise.all([
        customExecutor.executeBatch(batchInput1),
        customExecutor.executeBatch(batchInput2),
      ]);
      expect(res.every((r) => r.status === 'settled')).toBe(true);
      return waitingCalls;
    } finally {
      await f.close();
    }
  };

  await makeRunner('isolated');
  expect(maxConcurrentByMode.isolated).toBe(2);

  const sharedWaiting = await makeRunner('shared');
  expect(maxConcurrentByMode.shared).toBe(1);
  expect(sharedWaiting.length).toBeGreaterThanOrEqual(1);
});
