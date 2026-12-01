import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { stat, mkdtemp } from 'node:fs/promises';
import { initialProjection, projectBatch, projectBatchWithChanges } from '@saturn-universe/projections';
import type { ProjectionState } from '@saturn-universe/projections';
import { RuntimeError, eventPositionCodec } from '@saturn-universe/core';
import type {
  CommandId,
  RuntimeEvent,
  EventType,
  AgentExecutionScope,
  EventIntent,
  Id,
  RunAgent,
  RunConfig,
  RunScope,
} from '@saturn-universe/core';
import { runtimeHarness } from './fixtures/runtime-fixtures.js';
import { nativeResponse, callItem } from './fixtures/responses-fixtures.js';
import { hash, command, config, event, time } from './fixtures/event-fixtures.js';
import { toolHarness } from './fixtures/tool-fixtures.js';
import { pathToFileURL } from 'node:url';
import { openSqliteStore, restoreSqliteBackup } from '@saturn-universe/storage';
import { Sqlite } from '../packages/storage/src/driver.js';

interface RecordedBatch {
  previous: ProjectionState;
  events: readonly RuntimeEvent[];
}
const trace: RecordedBatch[] = [];

beforeAll(async () => {
  const f = await runtimeHarness({
    model: (_body, index) => ({
      response: nativeResponse(index === 0 ? [callItem('counter', '{"delta":1}')] : undefined),
    }),
    policy: {
      async evaluate() {
        return { decision: 'ask', reason: 'Approval' };
      },
    },
  });
  try {
    await f.runtime.loop.drive(f.task.runId, new AbortController().signal);
    const call = (await f.store.toolReader.pending(f.task.turnId))[0]!;
    await f.runtime.executor.resolveApproval(
      {
        approvalId: call.approval!.request.approvalId,
        toolCallId: call.call.id,
        approved: true,
        decidedBy: 'test',
        decidedAt: f.clock.now(),
        reason: 'Approved',
      },
      randomUUID() as CommandId,
    );
    await f.runtime.loop.resume(f.task.runId, randomUUID() as CommandId);
    await f.runtime.loop.drive(f.task.runId, new AbortController().signal);
    const { route } = await f.environment.load(f.task.runId);
    await f.runtime.journal.append('archive-idle-session', [
      f.runtime.journal.event('agent_session.archived', route, { reason: 'session_archived' }),
      f.runtime.journal.event(
        'session.archived',
        { kind: 'session', workspaceId: route.workspaceId, sessionId: route.sessionId },
        { reason: 'done' },
      ),
    ]);
    await f.runtime.journal.append('archive-idle-workspace', [
      f.runtime.journal.event(
        'workspace.archived',
        { kind: 'workspace', workspaceId: route.workspaceId },
        { reason: 'done' },
      ),
    ]);
    const events = await f.store.readGlobal(eventPositionCodec.parse('0'), await f.store.head(), 1000);
    let state = initialProjection();
    const batches = new Map<string, RuntimeEvent[]>();
    for (const event of events) {
      const batch = batches.get(event.metadata.commandId) ?? [];
      batch.push(event);
      batches.set(event.metadata.commandId, batch);
    }
    for (const batch of batches.values()) {
      trace.push({ previous: state, events: batch });
      state = projectBatch(state, batch, hash);
    }
    expect(state).toEqual((await f.store.snapshot()).state);
  } finally {
    await f.close();
  }
});

function batch(type: EventType): RecordedBatch {
  return trace.find((item) => item.events.some((event) => event.type === type))!;
}
function invalid(previous: ProjectionState, events: readonly RuntimeEvent[], message: string) {
  const streams = { ...previous.streams };
  events = events.map((event) => {
    const key = `${event.stream.kind}:${event.stream.id}`;
    streams[key] = (streams[key] ?? 0) + 1;
    return { ...event, streamSeq: streams[key]! };
  });
  const digest = hash(previous);
  expect(() => projectBatch(previous, events, hash)).toThrow(RuntimeError);
  expect(() => projectBatch(previous, events, hash)).toThrow(
    expect.objectContaining({ code: 'INVALID_TRANSITION', message: expect.stringContaining(message) }),
  );
  expect(hash(previous)).toBe(digest);
}

describe('projectBatch rules exercised directly from real committed event batches', () => {
  it('checks cross-entity identity and required membership/binding boundaries', () => {
    const session = batch('session.created');
    invalid(
      session.previous,
      session.events.filter((event) => event.type !== 'session.agent.bound'),
      'main binding',
    );
    const run = batch('run.created');
    invalid(
      run.previous,
      run.events.filter((event) => event.type !== 'run.agent.attached'),
      'membership',
    );
    const start = batch('run.started');
    invalid(
      start.previous,
      start.events.map((event) =>
        event.type === 'run.started'
          ? {
              ...event,
              scope: { ...event.scope, runId: 'foreign-run' as import('@saturn-universe/core').RunId },
            }
          : event,
      ),
      'missing reference',
    );
  });

  it('requires requested/Step and responded/assistant/completed-Step pairing', () => {
    const request = batch('model.requested');
    invalid(
      request.previous,
      request.events.filter((event) => event.type !== 'step.started'),
      'missing reference',
    );
    const response = batch('model.responded');
    invalid(
      response.previous,
      response.events.filter((event) => event.type !== 'step.completed'),
      'completed Step',
    );
    const assistantOnly = response.events
      .filter((event) => event.type === 'message.assistant.added')
      .map((event) => ({
        ...event,
        streamSeq: response.previous.streams[`${event.stream.kind}:${event.stream.id}`]! + 1,
      }));
    invalid(response.previous, assistantOnly, 'assistant without response');
  });

  it('blocks new work after cancellation/pause while permitting persisted settlements', () => {
    const request = batch('model.requested');
    const runId = request.events.find((event) => event.type === 'model.requested')!.scope.runId;
    for (const status of ['paused', 'cancelling'] as const) {
      const previous = {
        ...request.previous,
        runStates: {
          ...request.previous.runStates,
          [runId]: { ...request.previous.runStates[runId]!, status },
        },
      };
      invalid(previous, request.events, 'run cannot schedule');
    }
    const response = batch('model.responded');
    const cancelling = {
      ...response.previous,
      runStates: {
        ...response.previous.runStates,
        [runId]: { ...response.previous.runStates[runId]!, status: 'cancelling' as const },
      },
    };
    invalid(cancelling, response.events, 'cancellation guard');
  });

  it('reserves/settles tokens and rejects invalid reservation/limit admission', () => {
    const request = batch('model.requested');
    const requested = request.events.find((event) => event.type === 'model.requested')!;
    const admitted = projectBatch(request.previous, request.events, hash);
    expect(admitted.runStates[requested.scope.runId]!.reservedTokens).toBe(
      requested.payload.request.budget.reservedTotalTokens,
    );
    invalid(
      request.previous,
      request.events.map((event) =>
        event.type === 'model.requested'
          ? {
              ...event,
              payload: {
                ...event.payload,
                request: {
                  ...event.payload.request,
                  budget: { ...event.payload.request.budget, reservedTotalTokens: 1 },
                },
              },
            }
          : event,
      ),
      'reservation',
    );
    const runId = requested.scope.runId;
    const limited = {
      ...request.previous,
      runStates: {
        ...request.previous.runStates,
        [runId]: { ...request.previous.runStates[runId]!, modelAttempts: 999 },
      },
    };
    invalid(limited, request.events, 'limit exceeded');
    const response = batch('model.responded');
    const settled = projectBatch(response.previous, response.events, hash);
    expect(settled.runStates[runId]!.reservedTokens).toBe(0);
    expect(settled.runStates[runId]!.chargedUsage).toMatchObject({ inputTokens: 20, outputTokens: 10 });
  });

  it('enforces attempt/settlement boundaries and keeps mutable previous facts intact', () => {
    const completed = batch('tool.call.completed');
    invalid(
      completed.previous,
      completed.events.filter((event) => event.type !== 'tool.call.settled'),
      'settlement',
    );
    const result = projectBatchWithChanges(completed.previous, completed.events, hash);
    const settled = completed.events.find((event) => event.type === 'tool.call.settled')!;
    const duplicate = {
      ...settled,
      id: randomUUID() as RuntimeEvent['id'],
      position: eventPositionCodec.fromDatabase(BigInt(result.state.through) + 1n),
      streamSeq: result.state.streams[`${settled.stream.kind}:${settled.stream.id}`]! + 1,
    };
    invalid(result.state, [duplicate], 'cannot settle');
    const response = batch('model.responded');
    const previousDigest = hash(response.previous);
    const next = projectBatch(response.previous, response.events, hash);
    expect(hash(response.previous)).toBe(previousDigest);
    expect(Object.values(response.previous.models)[0]!.status).toBe('requested');
    expect(next.workspaces).toBe(response.previous.workspaces);
    expect(Object.values(next.workspaces)[0]).toBe(Object.values(response.previous.workspaces)[0]);
    expect(Object.values(next.models)[0]).not.toBe(Object.values(response.previous.models)[0]);
  });

  it('releases occupancy at terminal lifecycle boundaries and retains historical data', () => {
    const terminal = batch('run.completed');
    const next = projectBatch(terminal.previous, terminal.events, hash);
    expect(next.occupancy).toEqual({});
    expect(Object.values(next.runs)[0]!.status).toBe('completed');
    expect(Object.values(next.agentSessions)[0]!.status).toBe('open');
    expect(
      Object.values(next.surfaces)[0]!.items.filter((item) => item.message.role === 'tool'),
    ).toHaveLength(1);
    expect(terminal.previous.occupancy).not.toEqual({});
    const archive = batch('session.archived');
    invalid(
      archive.previous,
      archive.events.filter((event) => event.type !== 'agent_session.archived'),
      'session-owned stream',
    );
    const archived = projectBatch(archive.previous, archive.events, hash);
    expect(Object.values(archived.agentSessions)[0]!.status).toBe('archived');
    expect(Object.values(archived.sessions)[0]!.status).toBe('archived');
    const workspace = batch('workspace.archived');
    expect(
      Object.values(projectBatch(workspace.previous, workspace.events, hash).workspaces)[0]!.status,
    ).toBe('archived');
  });
});

it('directly preserves unknown/reconciliation and rejects implicit settlement of an unknown attempt', async () => {
  const f = await toolHarness({ counterHold: true });
  try {
    const pending = f.executor.executeBatch(f.input);
    const ledger = path.join(f.root, 'counter/effects.jsonl');
    for (let tries = 0; tries < 200 && !(await stat(ledger).catch(() => undefined)); tries++)
      await new Promise((resolve) => setTimeout(resolve, 5));
    expect((await stat(ledger)).size).toBeGreaterThan(0);
    f.controller.abort();
    await pending;
    const unknown = (await f.store.snapshot()).state;
    expect(unknown.calls[f.toolCalls[0]!.id]!.status).toBe('outcome_unknown');
    await f.executor.reconcile(
      f.toolCalls[0]!.id,
      { kind: 'abandon_unknown', acceptedBy: 'test', reason: 'Recorded risk acceptance' },
      randomUUID() as CommandId,
    );
    const events = await f.store.readGlobal(unknown.through, await f.store.head(), 1000);
    const settledOnly = events
      .filter((event) => event.type === 'tool.call.settled')
      .map((event) => ({
        ...event,
        streamSeq: unknown.streams[`${event.stream.kind}:${event.stream.id}`]! + 1,
      }));
    invalid(unknown, settledOnly, 'cannot settle');
    const next = projectBatch(unknown, events, hash);
    expect(next.calls[f.toolCalls[0]!.id]!).toMatchObject({
      status: 'settled',
      result: { effect: 'unknown' },
    });
    expect(unknown.calls[f.toolCalls[0]!.id]!.status).toBe('outcome_unknown');
    expect(next.runStates[f.task.runId]!.unresolvedCallIds).toEqual([]);
  } finally {
    await f.close();
  }
});

const id = <K extends string>() => randomUUID() as Id<K>;
const usage = { inputTokens: 0, outputTokens: 0, accuracy: 'reported' } as const;

it('keeps team admission, inbox, shared limits and cancellation consistent across EventLog replay', async () => {
  const directory = await mkdtemp(path.resolve('.tmp/team-state-'));
  const filename = path.join(directory, 'runtime.sqlite');
  const workspaceId = id<'workspace'>();
  const sessionId = id<'session'>();
  const runId = id<'run'>();
  const workspaceScope = { kind: 'workspace', workspaceId } as const;
  const sessionScope = { kind: 'session', workspaceId, sessionId } as const;
  const runScope: RunScope = { kind: 'run', workspaceId, sessionId, runId };
  const rootUri = pathToFileURL(directory).href;
  const teamConfig: RunConfig = {
    ...config,
    limits: { ...config.limits, maxSteps: 1 },
    team: {
      concurrency: 1,
      members: [
        { id: 'first', parent: 'main', task: 'First task' },
        { id: 'second', parent: 'main', task: 'Second task' },
        { id: 'unstarted', parent: 'second', task: 'Unstarted task' },
      ],
    },
  };
  const member = (teamMemberId: string) => {
    const role = teamMemberId === 'main' ? 'main' : 'worker';
    const agentId = id<'agent'>();
    const agentSessionId = id<'agent-session'>();
    const route: AgentExecutionScope = {
      kind: 'agent_session',
      workspaceId,
      sessionId,
      runId,
      agentId,
      agentSessionId,
    };
    const owner =
      role === 'main'
        ? ({ scope: 'session', sessionId } as const)
        : ({ scope: 'run', sessionId, runId } as const);
    const membership: RunAgent = { runId, agentId, agentSessionId, role, teamMemberId, config: teamConfig };
    const create = [
      event('agent.created', workspaceScope, {
        agent: {
          id: agentId,
          workspaceId,
          role,
          defaultScope: owner.scope,
          modeRef: config.modeRef,
          createdAt: time,
        },
      }),
      event(
        'agent_session.created',
        role === 'main' ? { kind: 'agent_session', workspaceId, sessionId, agentId, agentSessionId } : route,
        {
          agentSession: { id: agentSessionId, workspaceId, agentId, owner, status: 'open', createdAt: time },
        },
      ),
    ];
    const turnId = id<'turn'>();
    const inputMessageId = id<'message'>();
    return {
      route,
      membership,
      create,
      turnId,
      inputMessageId,
      queue: [
        event('turn.queued', route, { turnId, inputMessageId, ordinal: 1 }),
        event('message.user.added', route, {
          message: {
            id: inputMessageId,
            agentSessionId,
            runId,
            turnId,
            role: 'user',
            content: [{ type: 'text', text: teamMemberId }],
          },
        }),
      ],
      start: event('turn.started', route, { turnId, startedAt: time }),
    };
  };
  const main = member('main');
  const first = member('first');
  const second = member('second');
  const unstarted = member('unstarted');
  const store = await openSqliteStore({ filename, instanceId: 'team-state' });
  try {
    await command(store, [
      event('workspace.created', workspaceScope, {
        workspace: { id: workspaceId, rootUri, status: 'open', createdAt: time },
      }),
      event('session.created', sessionScope, {
        session: { id: sessionId, workspaceId, title: 'team', status: 'open', createdAt: time },
      }),
      ...main.create,
      event('session.agent.bound', sessionScope, {
        binding: {
          sessionId,
          agentId: main.route.agentId,
          agentSessionId: main.route.agentSessionId,
          role: 'main',
        },
      }),
    ]);
    const admission: EventIntent[] = [
      event('run.created', runScope, {
        runId,
        inputMessageId: main.inputMessageId,
        workingDirectoryUri: rootUri,
      }),
      event('run.agent.attached', runScope, { membership: main.membership }),
      ...main.queue,
    ];
    const beforeAdmission = await store.head();
    await expect(command(store, admission)).rejects.toThrow('entire roster');
    expect(await store.head()).toBe(beforeAdmission);
    await command(store, [
      ...admission,
      ...[first, second, unstarted].flatMap((worker) => [
        ...worker.create,
        event('run.agent.attached', runScope, { membership: worker.membership }),
      ]),
      event('run.started', runScope, { startedAt: time }),
      ...first.queue,
      ...unstarted.queue,
    ]);
    await expect(command(store, [main.start])).rejects.toThrow('waiting for child reports');
    await command(store, [first.start]);
    await expect(command(store, [unstarted.start])).rejects.toThrow('team concurrency exceeded');

    const firstStep = id<'step'>();
    await command(store, [
      event('step.started', first.route, {
        step: { id: firstStep, turnId: first.turnId, ordinal: 1, kind: 'runtime', status: 'running' },
      }),
      event('step.completed', first.route, { stepId: firstStep }),
      event('turn.paused', first.route, { turnId: first.turnId, reason: 'approval' }),
    ]);
    await command(store, [unstarted.start]);
    await expect(
      command(store, [
        event('step.started', unstarted.route, {
          step: {
            id: id<'step'>(),
            turnId: unstarted.turnId,
            ordinal: 1,
            kind: 'runtime',
            status: 'running',
          },
        }),
      ]),
    ).rejects.toMatchObject({ code: 'RUN_BUDGET_EXCEEDED' });

    const message = { messageId: id<'message'>(), from: 'main', to: 'first', text: 'Team update' };
    await command(store, [event('run.team.message.sent', runScope, message)]);
    const unread = (await store.snapshot()).state.teams[runId]!;
    expect(unread.inbox).toEqual([{ ...message, sentAt: time }]);
    await expect(
      command(store, [
        event('run.team.message.read', runScope, { messageId: message.messageId, memberId: 'second' }),
      ]),
    ).rejects.toThrow('unread recipient');
    expect((await store.snapshot()).state.teams[runId]).toEqual(unread);
    await command(store, [
      event('run.team.message.read', runScope, { messageId: message.messageId, memberId: 'first' }),
    ]);

    await command(store, [
      event('run.cancel_requested', runScope, { reason: 'test' }),
      ...[main, first, unstarted].map((worker) =>
        event('turn.interrupted', worker.route, {
          turnId: worker.turnId,
          reason: 'cancelled',
          usage,
          unresolvedCallIds: [],
        }),
      ),
      event('run.cancelled', runScope, { reason: 'test', unresolvedCallIds: [] }),
      ...[first, second, unstarted].map(({ route }) =>
        event('agent_session.archived', route, { reason: 'run_ended' }),
      ),
    ]);
    const final = (await store.snapshot()).state;
    const team = final.teams[runId]!;
    expect(team.inbox).toEqual([{ ...message, sentAt: time, readAt: time }]);
    expect(team.tasks).toEqual([
      { memberId: 'first', task: 'First task', turnId: first.turnId, status: 'interrupted' },
      { memberId: 'second', task: 'Second task', status: 'interrupted' },
      { memberId: 'unstarted', task: 'Unstarted task', turnId: unstarted.turnId, status: 'interrupted' },
    ]);
    expect(final.runStates[runId]?.stepsStarted).toBe(1);
    const rebuilt = await store.rebuild();
    expect(rebuilt.digest).toBe(hash(final));
    const db = new Sqlite(filename, { readonly: true });
    try {
      const row = db
        .prepare('SELECT team_json FROM teams WHERE generation=? AND run_id=?')
        .get(rebuilt.generation, runId);
      expect(JSON.parse(String(row?.team_json))).toEqual(team);
    } finally {
      db.close();
    }
    const source = path.join(directory, 'backup.sqlite');
    const destination = path.join(directory, 'restored.sqlite');
    await store.backup(source);
    await restoreSqliteBackup({ source, destination, instanceId: 'team-restore' });
    const restored = await openSqliteStore({ filename: destination, instanceId: 'team-restored' });
    try {
      expect((await restored.snapshot()).state.teams[runId]).toEqual(team);
    } finally {
      await restored.close();
    }
  } finally {
    await store.close();
  }
});
