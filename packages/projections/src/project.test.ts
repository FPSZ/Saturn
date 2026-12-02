import { expect, it } from 'vitest';
import { canonicalJson } from '@saturn-universe/core';
import type {
  AgentId,
  AgentSessionId,
  EventDataMap,
  EventType,
  MessageId,
  RunConfig,
  RunId,
  RuntimeEvent,
  SessionId,
  TurnId,
  WorkspaceId,
} from '@saturn-universe/core';
import { coreProjectionVersion, initialProjection, projectBatch, projectBatchWithChanges } from './index.js';
import { projectTeamTurn } from './team.js';

function fact<T extends EventType>(
  type: T,
  payload: EventDataMap[T],
  seq: number,
  options?: {
    scope?: RuntimeEvent<T>['scope'];
    stream?: RuntimeEvent<T>['stream'];
    streamSeq?: number;
  },
): RuntimeEvent<T> {
  return {
    type,
    payload,
    id: `event-${seq}`,
    eventVersion: 1,
    envelopeVersion: 1,
    scope: options?.scope ?? { kind: 'workspace', workspaceId: 'workspace' as WorkspaceId },
    stream: options?.stream ?? { kind: 'workspace', id: 'workspace' },
    streamSeq: options?.streamSeq ?? seq,
    position: String(seq),
    occurredAt: '2026-01-01T00:00:00Z',
    recordedAt: '2026-01-01T00:00:00Z',
    metadata: {
      actor: { kind: 'runtime', id: 'test' },
      correlationId: 'test',
      causationId: null,
      commandId: 'test',
      commandHash: 'test',
      commandEventIndex: 0,
      commandEventCount: 1,
    },
  } as RuntimeEvent<T>;
}

it('copies only dictionaries touched by actual events and keeps unchanged index dictionaries shared', () => {
  const initial = initialProjection();
  const created = projectBatchWithChanges(
    initial,
    [
      fact(
        'workspace.created',
        {
          workspace: {
            id: 'workspace' as import('@saturn-universe/core').WorkspaceId,
            rootUri: 'file:///fixture',
            status: 'open',
            createdAt: '2026-01-01T00:00:00Z',
          },
        },
        1,
      ),
    ],
    canonicalJson,
  );
  expect(created.state.workspaces).not.toBe(initial.workspaces);
  expect(created.state.calls).toBe(initial.calls);
  expect(created.state.steps).toBe(initial.steps);
  expect(created.state.indexes.runIdsBySession).toBe(initial.indexes.runIdsBySession);
  expect([...created.changes.workspaces]).toEqual(['workspace']);
  expect([...created.changes.steps]).toEqual([]);
  const { through: _through, indexes: _indexes, ...collections } = initial;
  expect(Object.keys(created.changes)).toEqual([...Object.keys(collections), 'messages']);
  expect(initial.workspaces).toEqual({});
});

it('supports frozen previous maps and never mutates them when a later event fails', () => {
  const initial = initialProjection();
  Object.freeze(initial.workspaces);
  const creation = fact(
    'workspace.created',
    {
      workspace: {
        id: 'workspace' as import('@saturn-universe/core').WorkspaceId,
        rootUri: 'file:///fixture',
        status: 'open',
        createdAt: '2026-01-01T00:00:00Z',
      },
    },
    1,
  );
  const duplicate = { ...creation, id: 'event-2', streamSeq: 2, position: '2' } as RuntimeEvent;
  const before = canonicalJson(initial);
  expect(() => projectBatchWithChanges(initial, [creation, duplicate], canonicalJson)).toThrow();
  expect(canonicalJson(initial)).toBe(before);
});

it('projects dynamic planner runs for both single and team decisions', () => {
  expect(coreProjectionVersion).toBe(12);
  const workspaceId = 'workspace' as WorkspaceId;
  const sessionId = 'session' as SessionId;
  const mainAgentId = 'agent-main' as AgentId;
  const mainAgentSessionId = 'as-main' as AgentSessionId;
  const plannerAgentId = 'agent-planner' as AgentId;
  const plannerAgentSessionId = 'as-planner' as AgentSessionId;
  const runId = 'run-1' as RunId;
  const mainTurnId = 'turn-main' as TurnId;
  const mainMessageId = 'msg-main' as MessageId;
  const plannerTurnId = 'turn-planner' as TurnId;
  const plannerMessageId = 'msg-planner' as MessageId;

  const baseConfig: RunConfig = {
    modeRef: 'm1',
    planner: { mode: 'auto', maxMembers: 4, concurrency: 2 },
    model: { providerId: 'p', modelId: 'm', profileRef: 'prof' },
    policyVersion: '1',
    toolSetVersion: '1',
    limits: {
      maxModelAttempts: 10,
      maxToolCalls: 10,
      maxSteps: 10,
      maxTotalTokens: 10000,
      wallTimeMs: 60000,
      modelTimeoutMs: 10000,
      toolTimeoutMs: 10000,
      maxParallelTools: 2,
    },
    retry: { modelMaxAttemptsPerCall: 1, toolMaxAttemptsPerCall: 1, baseDelayMs: 10, maxDelayMs: 10 },
    responses: { storage: 'local_stateless' },
  };
  const runScope = { kind: 'run' as const, workspaceId, sessionId, runId };
  const mainScope = {
    kind: 'agent_session' as const,
    workspaceId,
    sessionId,
    agentId: mainAgentId,
    agentSessionId: mainAgentSessionId,
  };
  const mainRunScope = { ...mainScope, runId };
  const plannerRunScope = {
    kind: 'agent_session' as const,
    workspaceId,
    sessionId,
    runId,
    agentId: plannerAgentId,
    agentSessionId: plannerAgentSessionId,
  };

  let state = projectBatch(
    initialProjection(),
    [
      fact(
        'workspace.created',
        {
          workspace: {
            id: workspaceId,
            rootUri: 'file:///fixture',
            status: 'open',
            createdAt: '2026-01-01T00:00:00Z',
          },
        },
        1,
      ),
      fact(
        'agent.created',
        {
          agent: {
            id: mainAgentId,
            workspaceId,
            role: 'main',
            defaultScope: 'session',
            modeRef: 'm1',
            createdAt: '2026-01-01T00:00:00Z',
          },
        },
        2,
        { streamSeq: 2 },
      ),
      fact(
        'session.created',
        {
          session: {
            id: sessionId,
            workspaceId,
            title: 'S',
            status: 'open',
            createdAt: '2026-01-01T00:00:00Z',
          },
        },
        3,
        {
          scope: { kind: 'session', workspaceId, sessionId },
          stream: { kind: 'session', id: sessionId },
          streamSeq: 1,
        },
      ),
      fact(
        'agent_session.created',
        {
          agentSession: {
            id: mainAgentSessionId,
            workspaceId,
            agentId: mainAgentId,
            owner: { scope: 'session', sessionId },
            status: 'open',
            createdAt: '2026-01-01T00:00:00Z',
          },
        },
        4,
        { scope: mainScope, stream: { kind: 'agent_session', id: mainAgentSessionId }, streamSeq: 1 },
      ),
      fact(
        'session.agent.bound',
        {
          binding: { sessionId, agentId: mainAgentId, agentSessionId: mainAgentSessionId, role: 'main' },
        },
        5,
        {
          scope: { kind: 'session', workspaceId, sessionId },
          stream: { kind: 'session', id: sessionId },
          streamSeq: 2,
        },
      ),
    ],
    canonicalJson,
  );

  state = projectBatch(
    state,
    [
      fact(
        'run.created',
        { runId, inputMessageId: mainMessageId, workingDirectoryUri: 'file:///fixture' },
        6,
        {
          scope: runScope,
          stream: { kind: 'run', id: runId },
          streamSeq: 1,
        },
      ),
      fact(
        'run.agent.attached',
        {
          membership: {
            runId,
            agentId: mainAgentId,
            agentSessionId: mainAgentSessionId,
            role: 'main',
            config: baseConfig,
          },
        },
        7,
        { scope: runScope, stream: { kind: 'run', id: runId }, streamSeq: 2 },
      ),
      fact(
        'agent.created',
        {
          agent: {
            id: plannerAgentId,
            workspaceId,
            role: 'specialist',
            defaultScope: 'run',
            modeRef: 'planner@1',
            createdAt: '2026-01-01T00:00:00Z',
          },
        },
        8,
        { streamSeq: 3 },
      ),
      fact(
        'agent_session.created',
        {
          agentSession: {
            id: plannerAgentSessionId,
            workspaceId,
            agentId: plannerAgentId,
            owner: { scope: 'run', sessionId, runId },
            status: 'open',
            createdAt: '2026-01-01T00:00:00Z',
          },
        },
        9,
        {
          scope: plannerRunScope,
          stream: { kind: 'agent_session', id: plannerAgentSessionId },
          streamSeq: 1,
        },
      ),
      fact(
        'run.agent.attached',
        {
          membership: {
            runId,
            agentId: plannerAgentId,
            agentSessionId: plannerAgentSessionId,
            role: 'worker',
            config: { ...baseConfig, modeRef: 'planner@1' },
          },
        },
        10,
        { scope: runScope, stream: { kind: 'run', id: runId }, streamSeq: 3 },
      ),
      fact('turn.queued', { turnId: mainTurnId, ordinal: 1, inputMessageId: mainMessageId }, 11, {
        scope: mainRunScope,
        stream: { kind: 'agent_session', id: mainAgentSessionId },
        streamSeq: 2,
      }),
      fact(
        'message.user.added',
        {
          message: {
            id: mainMessageId,
            agentSessionId: mainAgentSessionId,
            runId,
            turnId: mainTurnId,
            role: 'user',
            content: [{ type: 'text', text: 'hi' }],
          },
        },
        12,
        { scope: mainRunScope, stream: { kind: 'agent_session', id: mainAgentSessionId }, streamSeq: 3 },
      ),
      fact('run.started', { startedAt: '2026-01-01T00:00:01Z' }, 13, {
        scope: runScope,
        stream: { kind: 'run', id: runId },
        streamSeq: 4,
      }),
      fact('turn.queued', { turnId: plannerTurnId, ordinal: 1, inputMessageId: plannerMessageId }, 14, {
        scope: plannerRunScope,
        stream: { kind: 'agent_session', id: plannerAgentSessionId },
        streamSeq: 2,
      }),
      fact(
        'message.user.added',
        {
          message: {
            id: plannerMessageId,
            agentSessionId: plannerAgentSessionId,
            runId,
            turnId: plannerTurnId,
            role: 'user',
            content: [{ type: 'text', text: 'plan' }],
          },
        },
        15,
        {
          scope: plannerRunScope,
          stream: { kind: 'agent_session', id: plannerAgentSessionId },
          streamSeq: 3,
        },
      ),
    ],
    canonicalJson,
  );

  // Team decision attaches workers atomically with run.team.planned
  const team = { members: [{ id: 'w1', parent: 'main', task: 'work 1' }], concurrency: 2 };
  const workerAgentId = 'agent-w1' as AgentId;
  const workerAgentSessionId = 'as-w1' as AgentSessionId;
  const { planner: _planner, ...restConfig } = baseConfig;
  const workerConfig = { ...restConfig, team };
  const withTeam = projectBatch(
    state,
    [
      fact(
        'run.team.planned',
        {
          plannerAgentSessionId,
          decision: 'team',
          reason: 'Parallelizable',
          summary: 'Summary',
          team,
        },
        16,
        { scope: runScope, stream: { kind: 'run', id: runId }, streamSeq: 5 },
      ),
      fact(
        'agent.created',
        {
          agent: {
            id: workerAgentId,
            workspaceId,
            role: 'worker',
            defaultScope: 'run',
            modeRef: 'm1',
            createdAt: '2026-01-01T00:00:02Z',
          },
        },
        17,
        { streamSeq: 4 },
      ),
      fact(
        'agent_session.created',
        {
          agentSession: {
            id: workerAgentSessionId,
            workspaceId,
            agentId: workerAgentId,
            owner: { scope: 'run', sessionId, runId },
            status: 'open',
            createdAt: '2026-01-01T00:00:02Z',
          },
        },
        18,
        {
          scope: {
            kind: 'agent_session',
            workspaceId,
            sessionId,
            runId,
            agentId: workerAgentId,
            agentSessionId: workerAgentSessionId,
          },
          stream: { kind: 'agent_session', id: workerAgentSessionId },
          streamSeq: 1,
        },
      ),
      fact(
        'run.agent.attached',
        {
          membership: {
            runId,
            agentId: workerAgentId,
            agentSessionId: workerAgentSessionId,
            role: 'worker',
            teamMemberId: 'w1',
            config: workerConfig,
          },
        },
        19,
        { scope: runScope, stream: { kind: 'run', id: runId }, streamSeq: 6 },
      ),
    ],
    canonicalJson,
  );
  expect(withTeam.teams[runId]?.members).toHaveLength(2);
  expect(withTeam.teams[runId]?.members[0]).toMatchObject({
    id: 'main',
    turnId: mainTurnId,
    status: 'queued',
  });
  expect(withTeam.teams[runId]?.plan).toMatchObject({
    plannerAgentSessionId,
    decision: 'team',
    reason: 'Parallelizable',
    summary: 'Summary',
  });

  // Single decision creates a 1-member team with mainMember preserving mainTurn
  const withSingle = projectBatch(
    state,
    [
      fact(
        'run.team.planned',
        {
          plannerAgentSessionId,
          decision: 'single',
          reason: 'Simple',
          summary: 'Just do it',
        },
        16,
        { scope: runScope, stream: { kind: 'run', id: runId }, streamSeq: 5 },
      ),
    ],
    canonicalJson,
  );
  expect(withSingle.teams[runId]?.members).toHaveLength(1);
  expect(withSingle.teams[runId]?.tasks).toEqual([]);
  expect(withSingle.teams[runId]?.plan?.summary).toBe('Just do it');

  // Main turn can start on single plan without error
  const afterMainStart = projectBatch(
    withSingle,
    [
      fact('turn.started', { turnId: mainTurnId, startedAt: '2026-01-01T00:00:03Z' }, 17, {
        scope: mainRunScope,
        stream: { kind: 'agent_session', id: mainAgentSessionId },
        streamSeq: 4,
      }),
    ],
    canonicalJson,
  );
  expect(afterMainStart.teams[runId]?.members[0]?.status).toBe('running');

  // Structured planner fields and fallback flag are projected onto TeamPlanState
  const withStructuredSingle = projectBatch(
    state,
    [
      fact(
        'run.team.planned',
        {
          plannerAgentSessionId,
          decision: 'single',
          reason: 'Researched workspace',
          summary: 'Fix parser',
          fallback: false,
          evidence: ['  packages/core/src/index.ts:10  '],
          executionSteps: ['Edit index.ts', 'Run vitest'],
          verificationCriteria: ['vitest passes'],
        },
        16,
        { scope: runScope, stream: { kind: 'run', id: runId }, streamSeq: 5 },
      ),
    ],
    canonicalJson,
  );
  expect(withStructuredSingle.teams[runId]?.plan).toMatchObject({
    decision: 'single',
    fallback: false,
    evidence: ['packages/core/src/index.ts:10'],
    executionSteps: ['Edit index.ts', 'Run vitest'],
    verificationCriteria: ['vitest passes'],
  });

  // Fallback cannot be set on team decision
  expect(() =>
    projectBatch(
      state,
      [
        fact(
          'run.team.planned',
          {
            plannerAgentSessionId,
            decision: 'team',
            reason: 'Invalid fallback',
            fallback: true,
            team,
          },
          16,
          { scope: runScope, stream: { kind: 'run', id: runId }, streamSeq: 5 },
        ),
      ],
      canonicalJson,
    ),
  ).toThrow(/fallback plan must be single/);

  // Main turn in single-plan run can complete and then accept a durable continuation turn
  const requestId = 'req-1' as import('@saturn-universe/core').RequestId;
  const stepId = 'step-1' as import('@saturn-universe/core').StepId;
  const assistantId = 'msg-asst-1' as MessageId;
  const contTurnId = 'turn-main-2' as TurnId;
  const contMsgId = 'msg-main-2' as MessageId;
  const contReqId = 'req-2' as import('@saturn-universe/core').RequestId;
  const contStepId = 'step-2' as import('@saturn-universe/core').StepId;
  const contAsstId = 'msg-asst-2' as MessageId;

  const modelReq = {
    id: requestId,
    callGroupId: 'cg-1',
    attempt: 1,
    agentSessionId: mainAgentSessionId,
    runId,
    turnId: mainTurnId,
    model: baseConfig.model,
    binding: {
      profileId: 'p',
      profileRevision: '1',
      endpointFingerprint: 'fp',
      credentialScopeRef: 'cred',
      modelId: 'm',
      codecId: 'saturn-responses',
      codecVersion: 1,
      compatibilityKey: 'ck',
      capabilityDigest: 'cd',
    },
    responses: {
      version: 1 as const,
      binding: {
        profileId: 'p',
        profileRevision: '1',
        endpointFingerprint: 'fp',
        credentialScopeRef: 'cred',
        modelId: 'm',
        codecId: 'saturn-responses',
        codecVersion: 1,
        compatibilityKey: 'ck',
        capabilityDigest: 'cd',
      },
      epochId: 'ep-1',
      decision: { kind: 'new' as const },
      fullInputDigest: canonicalJson([]),
      configurationDigest: 'cfg',
      replaySources: [],
      transport: { kind: 'local_replay' as const },
    },
    responsesOptions: baseConfig.responses,
    output: { kind: 'text' as const },
    maxOutputTokens: 100,
    budget: { estimatedInputTokens: 10, reservedTotalTokens: 110, accuracy: 'tokenizer' as const },
    context: { surfaceSeq: 4, selectedMessageIds: [], assemblyHash: 'ah', providerVersions: {} },
  };
  const outputItems = [
    {
      kind: 'message' as const,
      value: {
        type: 'message' as const,
        role: 'assistant' as const,
        id: 'item-1',
        content: [{ type: 'output_text', text: 'partial' }],
      },
    },
  ];
  const modelResp = {
    requestId,
    providerResponseId: 'resp-1',
    content: [{ type: 'text' as const, text: 'partial' }],
    toolCalls: [],
    turnDisposition: 'final' as const,
    finishReason: 'stop' as const,
    usage: { inputTokens: 10, outputTokens: 5, accuracy: 'reported' as const },
    continuation: {
      version: 1 as const,
      protocol: 'openai-responses' as const,
      binding: modelReq.binding,
      epochId: 'ep-1',
      responseId: 'resp-1',
      sourceRequestId: requestId,
      requestInputDigest: modelReq.responses.fullInputDigest,
      configurationDigest: 'cfg',
      outputItems,
      outputDigest: canonicalJson(outputItems.map((i) => i.value)),
      providerMetadata: {},
      capture: { source: 'wire_json' as const, complete: true as const },
    },
  };

  let continued = projectBatch(
    afterMainStart,
    [
      fact(
        'step.started',
        { step: { id: stepId, turnId: mainTurnId, ordinal: 1, kind: 'model', status: 'running' } },
        18,
        { scope: mainRunScope, stream: { kind: 'agent_session', id: mainAgentSessionId }, streamSeq: 5 },
      ),
      fact('model.requested', { stepId, request: modelReq }, 19, {
        scope: mainRunScope,
        stream: { kind: 'agent_session', id: mainAgentSessionId },
        streamSeq: 6,
      }),
      fact('model.responded', { stepId, response: modelResp }, 20, {
        scope: mainRunScope,
        stream: { kind: 'agent_session', id: mainAgentSessionId },
        streamSeq: 7,
      }),
      fact(
        'message.assistant.added',
        {
          requestId,
          message: {
            id: assistantId,
            agentSessionId: mainAgentSessionId,
            runId,
            turnId: mainTurnId,
            role: 'assistant',
            content: [{ type: 'text', text: 'partial' }],
            toolCalls: [],
          },
        },
        21,
        { scope: mainRunScope, stream: { kind: 'agent_session', id: mainAgentSessionId }, streamSeq: 8 },
      ),
      fact('step.completed', { stepId }, 22, {
        scope: mainRunScope,
        stream: { kind: 'agent_session', id: mainAgentSessionId },
        streamSeq: 9,
      }),
      fact(
        'turn.completed',
        {
          turnId: mainTurnId,
          finalMessageId: assistantId,
          usage: { inputTokens: 10, outputTokens: 5, accuracy: 'reported' },
        },
        23,
        { scope: mainRunScope, stream: { kind: 'agent_session', id: mainAgentSessionId }, streamSeq: 10 },
      ),
    ],
    canonicalJson,
  );
  expect(continued.teams[runId]?.members[0]?.status).toBe('completed');

  const contReq = {
    ...modelReq,
    id: contReqId,
    callGroupId: 'cg-2',
    turnId: contTurnId,
    context: { ...modelReq.context, surfaceSeq: 13 },
  };
  const contResp = {
    ...modelResp,
    requestId: contReqId,
    providerResponseId: 'resp-2',
    content: [{ type: 'text' as const, text: 'verified' }],
    continuation: {
      ...modelResp.continuation,
      responseId: 'resp-2',
      sourceRequestId: contReqId,
    },
  };

  continued = projectBatch(
    continued,
    [
      fact('turn.queued', { turnId: contTurnId, ordinal: 2, inputMessageId: contMsgId }, 24, {
        scope: mainRunScope,
        stream: { kind: 'agent_session', id: mainAgentSessionId },
        streamSeq: 11,
      }),
      fact(
        'message.user.added',
        {
          message: {
            id: contMsgId,
            agentSessionId: mainAgentSessionId,
            runId,
            turnId: contTurnId,
            role: 'user',
            content: [{ type: 'text', text: 'Verify your fix' }],
          },
        },
        25,
        { scope: mainRunScope, stream: { kind: 'agent_session', id: mainAgentSessionId }, streamSeq: 12 },
      ),
      fact('turn.started', { turnId: contTurnId, startedAt: '2026-01-01T00:00:04Z' }, 26, {
        scope: mainRunScope,
        stream: { kind: 'agent_session', id: mainAgentSessionId },
        streamSeq: 13,
      }),
      fact(
        'step.started',
        { step: { id: contStepId, turnId: contTurnId, ordinal: 1, kind: 'model', status: 'running' } },
        27,
        { scope: mainRunScope, stream: { kind: 'agent_session', id: mainAgentSessionId }, streamSeq: 14 },
      ),
      fact('model.requested', { stepId: contStepId, request: contReq }, 28, {
        scope: mainRunScope,
        stream: { kind: 'agent_session', id: mainAgentSessionId },
        streamSeq: 15,
      }),
      fact('model.responded', { stepId: contStepId, response: contResp }, 29, {
        scope: mainRunScope,
        stream: { kind: 'agent_session', id: mainAgentSessionId },
        streamSeq: 16,
      }),
      fact(
        'message.assistant.added',
        {
          requestId: contReqId,
          message: {
            id: contAsstId,
            agentSessionId: mainAgentSessionId,
            runId,
            turnId: contTurnId,
            role: 'assistant',
            content: [{ type: 'text', text: 'verified' }],
            toolCalls: [],
          },
        },
        30,
        { scope: mainRunScope, stream: { kind: 'agent_session', id: mainAgentSessionId }, streamSeq: 17 },
      ),
      fact('step.completed', { stepId: contStepId }, 31, {
        scope: mainRunScope,
        stream: { kind: 'agent_session', id: mainAgentSessionId },
        streamSeq: 18,
      }),
      fact(
        'turn.completed',
        {
          turnId: contTurnId,
          finalMessageId: contAsstId,
          usage: { inputTokens: 20, outputTokens: 10, accuracy: 'reported' },
        },
        32,
        { scope: mainRunScope, stream: { kind: 'agent_session', id: mainAgentSessionId }, streamSeq: 19 },
      ),
    ],
    canonicalJson,
  );
  expect(continued.teams[runId]?.members[0]).toMatchObject({
    id: 'main',
    turnId: contTurnId,
    status: 'completed',
  });
});

it('projects run.search.* lifecycle and ignores search branch turns in team projection', () => {
  const workspaceId = 'workspace' as WorkspaceId;
  const sessionId = 'session' as SessionId;
  const mainAgentId = 'agent-main' as AgentId;
  const mainAgentSessionId = 'as-main' as AgentSessionId;
  const branchAgentId = 'agent-b1' as AgentId;
  const branchAgentSessionId = 'as-b1' as AgentSessionId;
  const runId = 'run-search' as RunId;
  const mainTurnId = 'turn-main' as TurnId;
  const mainMsgId = 'msg-main' as MessageId;
  const branchTurnId = 'turn-b1' as TurnId;
  const branchMsgId = 'msg-b1' as MessageId;

  const baseConfig: RunConfig = {
    modeRef: 'm1',
    search: { mode: 'selective', isolation: 'isolated' },
    model: { providerId: 'p', modelId: 'm', profileRef: 'prof' },
    policyVersion: '1',
    toolSetVersion: '4',
    limits: {
      maxModelAttempts: 10,
      maxToolCalls: 10,
      maxSteps: 10,
      maxTotalTokens: 10000,
      wallTimeMs: 60000,
      modelTimeoutMs: 10000,
      toolTimeoutMs: 10000,
      maxParallelTools: 2,
    },
    retry: { modelMaxAttemptsPerCall: 1, toolMaxAttemptsPerCall: 1, baseDelayMs: 10, maxDelayMs: 10 },
    responses: { storage: 'local_stateless' },
  };
  const runScope = { kind: 'run' as const, workspaceId, sessionId, runId };
  const mainScope = {
    kind: 'agent_session' as const,
    workspaceId,
    sessionId,
    agentId: mainAgentId,
    agentSessionId: mainAgentSessionId,
  };
  const branchRunScope = {
    kind: 'agent_session' as const,
    workspaceId,
    sessionId,
    runId,
    agentId: branchAgentId,
    agentSessionId: branchAgentSessionId,
  };

  const state = projectBatch(
    initialProjection(),
    [
      fact(
        'workspace.created',
        {
          workspace: {
            id: workspaceId,
            rootUri: 'file:///fixture',
            status: 'open',
            createdAt: '2026-01-01T00:00:00Z',
          },
        },
        1,
      ),
      fact(
        'agent.created',
        {
          agent: {
            id: mainAgentId,
            workspaceId,
            role: 'main',
            defaultScope: 'session',
            modeRef: 'm1',
            createdAt: '2026-01-01T00:00:00Z',
          },
        },
        2,
        { streamSeq: 2 },
      ),
      fact(
        'session.created',
        {
          session: {
            id: sessionId,
            workspaceId,
            title: 'Search',
            status: 'open',
            createdAt: '2026-01-01T00:00:00Z',
          },
        },
        3,
        {
          scope: { kind: 'session', workspaceId, sessionId },
          stream: { kind: 'session', id: sessionId },
          streamSeq: 1,
        },
      ),
      fact(
        'agent_session.created',
        {
          agentSession: {
            id: mainAgentSessionId,
            workspaceId,
            agentId: mainAgentId,
            owner: { scope: 'session', sessionId },
            status: 'open',
            createdAt: '2026-01-01T00:00:00Z',
          },
        },
        4,
        { scope: mainScope, stream: { kind: 'agent_session', id: mainAgentSessionId }, streamSeq: 1 },
      ),
      fact(
        'session.agent.bound',
        { binding: { sessionId, agentId: mainAgentId, agentSessionId: mainAgentSessionId, role: 'main' } },
        5,
        {
          scope: { kind: 'session', workspaceId, sessionId },
          stream: { kind: 'session', id: sessionId },
          streamSeq: 2,
        },
      ),
      fact('run.created', { runId, inputMessageId: mainMsgId, workingDirectoryUri: 'file:///fixture' }, 6, {
        scope: runScope,
        stream: { kind: 'run', id: runId },
        streamSeq: 1,
      }),
      fact(
        'run.agent.attached',
        {
          membership: {
            runId,
            agentId: mainAgentId,
            agentSessionId: mainAgentSessionId,
            role: 'main',
            config: baseConfig,
          },
        },
        7,
        { scope: runScope, stream: { kind: 'run', id: runId }, streamSeq: 2 },
      ),
      fact('turn.queued', { turnId: mainTurnId, ordinal: 1, inputMessageId: mainMsgId }, 8, {
        scope: { ...mainScope, runId },
        stream: { kind: 'agent_session', id: mainAgentSessionId },
        streamSeq: 2,
      }),
      fact(
        'message.user.added',
        {
          message: {
            id: mainMsgId,
            agentSessionId: mainAgentSessionId,
            runId,
            turnId: mainTurnId,
            role: 'user',
            content: [{ type: 'text', text: 'fix bug' }],
          },
        },
        9,
        {
          scope: { ...mainScope, runId },
          stream: { kind: 'agent_session', id: mainAgentSessionId },
          streamSeq: 3,
        },
      ),
      fact('run.started', { startedAt: '2026-01-01T00:00:01Z' }, 10, {
        scope: runScope,
        stream: { kind: 'run', id: runId },
        streamSeq: 3,
      }),
      fact(
        'run.search.started',
        {
          searchId: 'main-b1',
          trigger: 'consecutive_failures',
          anchorAgentSessionId: mainAgentSessionId,
          goal: 'fix bug',
          isolation: 'isolated',
          maxRollouts: 4,
          branchFactor: 2,
          maxDepth: 2,
          concurrency: 2,
        },
        11,
        { scope: runScope, stream: { kind: 'run', id: runId }, streamSeq: 4 },
      ),
      fact(
        'agent.created',
        {
          agent: {
            id: branchAgentId,
            workspaceId,
            role: 'specialist',
            defaultScope: 'run',
            modeRef: 'm1',
            createdAt: '2026-01-01T00:00:02Z',
          },
        },
        12,
        { streamSeq: 3 },
      ),
      fact(
        'agent_session.created',
        {
          agentSession: {
            id: branchAgentSessionId,
            workspaceId,
            agentId: branchAgentId,
            owner: { scope: 'run', sessionId, runId },
            status: 'open',
            createdAt: '2026-01-01T00:00:02Z',
          },
        },
        13,
        { scope: branchRunScope, stream: { kind: 'agent_session', id: branchAgentSessionId }, streamSeq: 1 },
      ),
      fact(
        'run.agent.attached',
        {
          membership: {
            runId,
            agentId: branchAgentId,
            agentSessionId: branchAgentSessionId,
            role: 'worker',
            searchBranchId: 'b1',
            branchWorkingDirectoryUri: 'file:///fixture/.saturn/branches/main-b1/b1',
            config: baseConfig,
          },
        },
        14,
        { scope: runScope, stream: { kind: 'run', id: runId }, streamSeq: 5 },
      ),
      fact('turn.queued', { turnId: branchTurnId, ordinal: 1, inputMessageId: branchMsgId }, 15, {
        scope: branchRunScope,
        stream: { kind: 'agent_session', id: branchAgentSessionId },
        streamSeq: 2,
      }),
      fact(
        'message.user.added',
        {
          message: {
            id: branchMsgId,
            agentSessionId: branchAgentSessionId,
            runId,
            turnId: branchTurnId,
            role: 'user',
            content: [{ type: 'text', text: 'hypothesis 1' }],
          },
        },
        16,
        { scope: branchRunScope, stream: { kind: 'agent_session', id: branchAgentSessionId }, streamSeq: 3 },
      ),
      fact(
        'run.search.branch.created',
        {
          searchId: 'main-b1',
          branchId: 'b1',
          parentBranchId: null,
          depth: 1,
          mode: 'wider',
          hypothesis: 'Check parser off-by-one',
          strategy: 'Inspect parser.ts',
          agentSessionId: branchAgentSessionId,
          workspaceKind: 'shallow_copy',
        },
        17,
        { scope: runScope, stream: { kind: 'run', id: runId }, streamSeq: 6 },
      ),
      fact(
        'run.search.branch.evaluated',
        {
          searchId: 'main-b1',
          branchId: 'b1',
          hardScore: 1,
          softScore: 0.9,
          combinedScore: 0.97,
          verdict: 'solved',
          summary: 'Fixed parser and all tests pass',
        },
        18,
        { scope: runScope, stream: { kind: 'run', id: runId }, streamSeq: 7 },
      ),
      fact(
        'run.search.converged',
        {
          searchId: 'main-b1',
          winnerBranchId: 'b1',
          outcome: 'solved',
          winnerSummary: 'Fixed parser and all tests pass',
          mergedReflections: [],
          mergedFiles: ['src/parser.ts'],
        },
        19,
        { scope: runScope, stream: { kind: 'run', id: runId }, streamSeq: 8 },
      ),
    ],
    canonicalJson,
  );

  expect(state.searches[runId]).toHaveLength(1);
  expect(state.searches[runId]![0]).toMatchObject({
    searchId: 'main-b1',
    status: 'solved',
    winnerBranchId: 'b1',
    mergedFiles: ['src/parser.ts'],
  });
  expect(state.searches[runId]![0]!.branches[0]).toMatchObject({
    branchId: 'b1',
    status: 'solved',
    combinedScore: 0.97,
  });
});

it('projects dynamic spawn_team from main without attaching the completed trigger turn', () => {
  const workspaceId = 'workspace' as WorkspaceId;
  const sessionId = 's-dyn' as SessionId;
  const mainAgentId = 'a-dyn-main' as AgentId;
  const mainAgentSessionId = 'as-dyn-main' as AgentSessionId;
  const workerAgentId = 'a-dyn-w1' as AgentId;
  const workerAgentSessionId = 'as-dyn-w1' as AgentSessionId;
  const runId = 'r-dyn' as RunId;
  const turn1Id = 't-dyn-1' as TurnId;
  const msg1Id = 'm-dyn-1' as MessageId;
  const req1Id = 'req-dyn-1' as import('@saturn-universe/core').RequestId;
  const step1Id = 'step-dyn-1' as import('@saturn-universe/core').StepId;
  const asst1Id = 'asst-dyn-1' as MessageId;
  const workerTurnId = 't-dyn-w1' as TurnId;
  const workerMsgId = 'm-dyn-w1' as MessageId;
  const workerReqId = 'req-dyn-w1' as import('@saturn-universe/core').RequestId;
  const workerStepId = 'step-dyn-w1' as import('@saturn-universe/core').StepId;
  const workerAsstId = 'asst-dyn-w1' as MessageId;
  const turn2Id = 't-dyn-2' as TurnId;
  const msg2Id = 'm-dyn-2' as MessageId;
  const req2Id = 'req-dyn-2' as import('@saturn-universe/core').RequestId;
  const step2Id = 'step-dyn-2' as import('@saturn-universe/core').StepId;
  const asst2Id = 'asst-dyn-2' as MessageId;

  const baseConfig: RunConfig = {
    modeRef: 'm1',
    model: { providerId: 'p', modelId: 'm', profileRef: 'prof' },
    policyVersion: '1',
    toolSetVersion: '4',
    limits: {
      maxModelAttempts: 10,
      maxToolCalls: 10,
      maxSteps: 10,
      maxTotalTokens: 10000,
      wallTimeMs: 60000,
      modelTimeoutMs: 10000,
      toolTimeoutMs: 10000,
      maxParallelTools: 2,
    },
    retry: { modelMaxAttemptsPerCall: 1, toolMaxAttemptsPerCall: 1, baseDelayMs: 10, maxDelayMs: 10 },
    responses: { storage: 'local_stateless' },
  };
  const runScope = { kind: 'run' as const, workspaceId, sessionId, runId };
  const mainSessionScope = {
    kind: 'agent_session' as const,
    workspaceId,
    sessionId,
    agentId: mainAgentId,
    agentSessionId: mainAgentSessionId,
  };
  const mainRunScope = { ...mainSessionScope, runId };
  const workerRunScope = {
    kind: 'agent_session' as const,
    workspaceId,
    sessionId,
    runId,
    agentId: workerAgentId,
    agentSessionId: workerAgentSessionId,
  };
  const binding = {
    profileId: 'p',
    profileRevision: '1',
    endpointFingerprint: 'fp',
    credentialScopeRef: 'cred',
    modelId: 'm',
    codecId: 'saturn-responses',
    codecVersion: 1,
    compatibilityKey: 'ck',
    capabilityDigest: 'cd',
  };
  const makeResp = (
    requestId: import('@saturn-universe/core').RequestId,
    responseId: string,
    text: string,
  ) => {
    const outputItems = [
      {
        kind: 'message' as const,
        value: {
          type: 'message' as const,
          role: 'assistant' as const,
          id: `item-${responseId}`,
          content: [{ type: 'output_text', text }],
        },
      },
    ];
    return {
      requestId,
      providerResponseId: responseId,
      content: [{ type: 'text' as const, text }],
      toolCalls: [],
      turnDisposition: 'final' as const,
      finishReason: 'stop' as const,
      usage: { inputTokens: 10, outputTokens: 5, accuracy: 'reported' as const },
      continuation: {
        version: 1 as const,
        protocol: 'openai-responses' as const,
        binding,
        epochId: 'ep-1',
        responseId,
        sourceRequestId: requestId,
        requestInputDigest: canonicalJson([]),
        configurationDigest: 'cfg',
        outputItems,
        outputDigest: canonicalJson(outputItems.map((i) => i.value)),
        providerMetadata: {},
        capture: { source: 'wire_json' as const, complete: true as const },
      },
    };
  };
  const makeReq = (
    id: import('@saturn-universe/core').RequestId,
    agentSessionId: AgentSessionId,
    turnId: TurnId,
    surfaceSeq: number,
  ) => ({
    id,
    callGroupId: `cg-${id}`,
    attempt: 1,
    agentSessionId,
    runId,
    turnId,
    model: baseConfig.model,
    binding,
    responses: {
      version: 1 as const,
      binding,
      epochId: 'ep-1',
      decision: { kind: 'new' as const },
      fullInputDigest: canonicalJson([]),
      configurationDigest: 'cfg',
      replaySources: [],
      transport: { kind: 'local_replay' as const },
    },
    responsesOptions: baseConfig.responses,
    output: { kind: 'text' as const },
    maxOutputTokens: 100,
    budget: { estimatedInputTokens: 10, reservedTotalTokens: 110, accuracy: 'tokenizer' as const },
    context: { surfaceSeq, selectedMessageIds: [], assemblyHash: 'ah', providerVersions: {} },
  });

  const teamConfig = { members: [{ id: 'w1', parent: 'main', task: 'Do W1' }] };

  const afterSpawn = projectBatch(
    initialProjection(),
    [
      fact(
        'workspace.created',
        {
          workspace: {
            id: workspaceId,
            rootUri: 'file:///fixture',
            status: 'open',
            createdAt: '2026-01-01T00:00:00Z',
          },
        },
        1,
      ),
      fact(
        'agent.created',
        {
          agent: {
            id: mainAgentId,
            workspaceId,
            role: 'main',
            defaultScope: 'session',
            modeRef: 'm1',
            createdAt: '2026-01-01T00:00:00Z',
          },
        },
        2,
        { streamSeq: 2 },
      ),
      fact(
        'session.created',
        {
          session: {
            id: sessionId,
            workspaceId,
            title: 'Dynamic team',
            status: 'open',
            createdAt: '2026-01-01T00:00:00Z',
          },
        },
        3,
        {
          scope: { kind: 'session', workspaceId, sessionId },
          stream: { kind: 'session', id: sessionId },
          streamSeq: 1,
        },
      ),
      fact(
        'agent_session.created',
        {
          agentSession: {
            id: mainAgentSessionId,
            workspaceId,
            agentId: mainAgentId,
            owner: { scope: 'session', sessionId },
            status: 'open',
            createdAt: '2026-01-01T00:00:00Z',
          },
        },
        4,
        { scope: mainSessionScope, stream: { kind: 'agent_session', id: mainAgentSessionId }, streamSeq: 1 },
      ),
      fact(
        'session.agent.bound',
        { binding: { sessionId, agentId: mainAgentId, agentSessionId: mainAgentSessionId, role: 'main' } },
        5,
        {
          scope: { kind: 'session', workspaceId, sessionId },
          stream: { kind: 'session', id: sessionId },
          streamSeq: 2,
        },
      ),
      fact('run.created', { runId, inputMessageId: msg1Id, workingDirectoryUri: 'file:///fixture' }, 6, {
        scope: runScope,
        stream: { kind: 'run', id: runId },
        streamSeq: 1,
      }),
      fact(
        'run.agent.attached',
        {
          membership: {
            runId,
            agentId: mainAgentId,
            agentSessionId: mainAgentSessionId,
            role: 'main',
            config: baseConfig,
          },
        },
        7,
        { scope: runScope, stream: { kind: 'run', id: runId }, streamSeq: 2 },
      ),
      fact('turn.queued', { turnId: turn1Id, ordinal: 1, inputMessageId: msg1Id }, 8, {
        scope: mainRunScope,
        stream: { kind: 'agent_session', id: mainAgentSessionId },
        streamSeq: 2,
      }),
      fact(
        'message.user.added',
        {
          message: {
            id: msg1Id,
            agentSessionId: mainAgentSessionId,
            runId,
            turnId: turn1Id,
            role: 'user',
            content: [{ type: 'text', text: 'do work' }],
          },
        },
        9,
        { scope: mainRunScope, stream: { kind: 'agent_session', id: mainAgentSessionId }, streamSeq: 3 },
      ),
      fact('run.started', { startedAt: '2026-01-01T00:00:01Z' }, 10, {
        scope: runScope,
        stream: { kind: 'run', id: runId },
        streamSeq: 3,
      }),
      fact('turn.started', { turnId: turn1Id, startedAt: '2026-01-01T00:00:01Z' }, 11, {
        scope: mainRunScope,
        stream: { kind: 'agent_session', id: mainAgentSessionId },
        streamSeq: 4,
      }),
      fact(
        'step.started',
        { step: { id: step1Id, turnId: turn1Id, ordinal: 1, kind: 'model', status: 'running' } },
        12,
        { scope: mainRunScope, stream: { kind: 'agent_session', id: mainAgentSessionId }, streamSeq: 5 },
      ),
      fact(
        'model.requested',
        { stepId: step1Id, request: makeReq(req1Id, mainAgentSessionId, turn1Id, 4) },
        13,
        {
          scope: mainRunScope,
          stream: { kind: 'agent_session', id: mainAgentSessionId },
          streamSeq: 6,
        },
      ),
      fact('model.responded', { stepId: step1Id, response: makeResp(req1Id, 'r1', 'spawning') }, 14, {
        scope: mainRunScope,
        stream: { kind: 'agent_session', id: mainAgentSessionId },
        streamSeq: 7,
      }),
      fact(
        'message.assistant.added',
        {
          requestId: req1Id,
          message: {
            id: asst1Id,
            agentSessionId: mainAgentSessionId,
            runId,
            turnId: turn1Id,
            role: 'assistant',
            content: [{ type: 'text', text: 'spawning' }],
            toolCalls: [],
          },
        },
        15,
        { scope: mainRunScope, stream: { kind: 'agent_session', id: mainAgentSessionId }, streamSeq: 8 },
      ),
      fact('step.completed', { stepId: step1Id }, 16, {
        scope: mainRunScope,
        stream: { kind: 'agent_session', id: mainAgentSessionId },
        streamSeq: 9,
      }),
      fact(
        'turn.completed',
        {
          turnId: turn1Id,
          finalMessageId: asst1Id,
          usage: { inputTokens: 10, outputTokens: 5, accuracy: 'reported' },
        },
        17,
        { scope: mainRunScope, stream: { kind: 'agent_session', id: mainAgentSessionId }, streamSeq: 10 },
      ),
      fact(
        'run.team.planned',
        {
          plannerAgentSessionId: mainAgentSessionId,
          decision: 'team',
          reason: 'Dynamic split',
          team: teamConfig,
        },
        18,
        { scope: runScope, stream: { kind: 'run', id: runId }, streamSeq: 4 },
      ),
      fact(
        'agent.created',
        {
          agent: {
            id: workerAgentId,
            workspaceId,
            role: 'worker',
            defaultScope: 'run',
            modeRef: 'm1',
            createdAt: '2026-01-01T00:00:02Z',
          },
        },
        19,
        { streamSeq: 3 },
      ),
      fact(
        'agent_session.created',
        {
          agentSession: {
            id: workerAgentSessionId,
            workspaceId,
            agentId: workerAgentId,
            owner: { scope: 'run', sessionId, runId },
            status: 'open',
            createdAt: '2026-01-01T00:00:02Z',
          },
        },
        20,
        { scope: workerRunScope, stream: { kind: 'agent_session', id: workerAgentSessionId }, streamSeq: 1 },
      ),
      fact(
        'run.agent.attached',
        {
          membership: {
            runId,
            agentId: workerAgentId,
            agentSessionId: workerAgentSessionId,
            role: 'worker',
            teamMemberId: 'w1',
            config: { ...baseConfig, team: teamConfig },
          },
        },
        21,
        { scope: runScope, stream: { kind: 'run', id: runId }, streamSeq: 5 },
      ),
    ],
    canonicalJson,
  );

  expect(afterSpawn.teams[runId]?.members[0]).toEqual({
    id: 'main',
    parent: null,
    agentSessionId: mainAgentSessionId,
    status: 'waiting',
  });
  expect(afterSpawn.teams[runId]?.members[1]).toEqual({
    id: 'w1',
    parent: 'main',
    agentSessionId: workerAgentSessionId,
    status: 'waiting',
  });

  const completed = projectBatch(
    afterSpawn,
    [
      fact('turn.queued', { turnId: workerTurnId, ordinal: 1, inputMessageId: workerMsgId }, 22, {
        scope: workerRunScope,
        stream: { kind: 'agent_session', id: workerAgentSessionId },
        streamSeq: 2,
      }),
      fact(
        'message.user.added',
        {
          message: {
            id: workerMsgId,
            agentSessionId: workerAgentSessionId,
            runId,
            turnId: workerTurnId,
            role: 'user',
            content: [{ type: 'text', text: 'Do W1' }],
          },
        },
        23,
        { scope: workerRunScope, stream: { kind: 'agent_session', id: workerAgentSessionId }, streamSeq: 3 },
      ),
      fact('turn.started', { turnId: workerTurnId, startedAt: '2026-01-01T00:00:03Z' }, 24, {
        scope: workerRunScope,
        stream: { kind: 'agent_session', id: workerAgentSessionId },
        streamSeq: 4,
      }),
      fact(
        'step.started',
        { step: { id: workerStepId, turnId: workerTurnId, ordinal: 1, kind: 'model', status: 'running' } },
        25,
        { scope: workerRunScope, stream: { kind: 'agent_session', id: workerAgentSessionId }, streamSeq: 5 },
      ),
      fact(
        'model.requested',
        { stepId: workerStepId, request: makeReq(workerReqId, workerAgentSessionId, workerTurnId, 4) },
        26,
        { scope: workerRunScope, stream: { kind: 'agent_session', id: workerAgentSessionId }, streamSeq: 6 },
      ),
      fact(
        'model.responded',
        { stepId: workerStepId, response: makeResp(workerReqId, 'rw1', 'w1 done') },
        27,
        {
          scope: workerRunScope,
          stream: { kind: 'agent_session', id: workerAgentSessionId },
          streamSeq: 7,
        },
      ),
      fact(
        'message.assistant.added',
        {
          requestId: workerReqId,
          message: {
            id: workerAsstId,
            agentSessionId: workerAgentSessionId,
            runId,
            turnId: workerTurnId,
            role: 'assistant',
            content: [{ type: 'text', text: 'w1 done' }],
            toolCalls: [],
          },
        },
        28,
        { scope: workerRunScope, stream: { kind: 'agent_session', id: workerAgentSessionId }, streamSeq: 8 },
      ),
      fact('step.completed', { stepId: workerStepId }, 29, {
        scope: workerRunScope,
        stream: { kind: 'agent_session', id: workerAgentSessionId },
        streamSeq: 9,
      }),
      fact(
        'turn.completed',
        {
          turnId: workerTurnId,
          finalMessageId: workerAsstId,
          usage: { inputTokens: 10, outputTokens: 5, accuracy: 'reported' },
        },
        30,
        { scope: workerRunScope, stream: { kind: 'agent_session', id: workerAgentSessionId }, streamSeq: 10 },
      ),
      fact('run.team.message.sent', { messageId: 'tm-1', from: 'w1', to: 'main', text: 'w1 done' }, 31, {
        scope: runScope,
        stream: { kind: 'run', id: runId },
        streamSeq: 6,
      }),
      fact('run.team.message.read', { messageId: 'tm-1', memberId: 'main' }, 32, {
        scope: runScope,
        stream: { kind: 'run', id: runId },
        streamSeq: 7,
      }),
      fact('turn.queued', { turnId: turn2Id, ordinal: 2, inputMessageId: msg2Id }, 33, {
        scope: mainRunScope,
        stream: { kind: 'agent_session', id: mainAgentSessionId },
        streamSeq: 11,
      }),
      fact(
        'message.user.added',
        {
          message: {
            id: msg2Id,
            agentSessionId: mainAgentSessionId,
            runId,
            turnId: turn2Id,
            role: 'user',
            content: [{ type: 'text', text: 'synthesize' }],
          },
        },
        34,
        { scope: mainRunScope, stream: { kind: 'agent_session', id: mainAgentSessionId }, streamSeq: 12 },
      ),
      fact('turn.started', { turnId: turn2Id, startedAt: '2026-01-01T00:00:04Z' }, 35, {
        scope: mainRunScope,
        stream: { kind: 'agent_session', id: mainAgentSessionId },
        streamSeq: 13,
      }),
      fact(
        'step.started',
        { step: { id: step2Id, turnId: turn2Id, ordinal: 1, kind: 'model', status: 'running' } },
        36,
        { scope: mainRunScope, stream: { kind: 'agent_session', id: mainAgentSessionId }, streamSeq: 14 },
      ),
      fact(
        'model.requested',
        { stepId: step2Id, request: makeReq(req2Id, mainAgentSessionId, turn2Id, 13) },
        37,
        {
          scope: mainRunScope,
          stream: { kind: 'agent_session', id: mainAgentSessionId },
          streamSeq: 15,
        },
      ),
      fact('model.responded', { stepId: step2Id, response: makeResp(req2Id, 'r2', 'final') }, 38, {
        scope: mainRunScope,
        stream: { kind: 'agent_session', id: mainAgentSessionId },
        streamSeq: 16,
      }),
      fact(
        'message.assistant.added',
        {
          requestId: req2Id,
          message: {
            id: asst2Id,
            agentSessionId: mainAgentSessionId,
            runId,
            turnId: turn2Id,
            role: 'assistant',
            content: [{ type: 'text', text: 'final' }],
            toolCalls: [],
          },
        },
        39,
        { scope: mainRunScope, stream: { kind: 'agent_session', id: mainAgentSessionId }, streamSeq: 17 },
      ),
      fact('step.completed', { stepId: step2Id }, 40, {
        scope: mainRunScope,
        stream: { kind: 'agent_session', id: mainAgentSessionId },
        streamSeq: 18,
      }),
      fact(
        'turn.completed',
        {
          turnId: turn2Id,
          finalMessageId: asst2Id,
          usage: { inputTokens: 10, outputTokens: 5, accuracy: 'reported' },
        },
        41,
        { scope: mainRunScope, stream: { kind: 'agent_session', id: mainAgentSessionId }, streamSeq: 19 },
      ),
    ],
    canonicalJson,
  );

  expect(completed.teams[runId]?.members[0]).toMatchObject({
    id: 'main',
    turnId: turn2Id,
    status: 'completed',
  });

  // Projection invariants for soft-checkpoint mid-turn reminders (must set steering: true)
  // and freshly queued coordinator wake turns (must NOT set steering: true).
  const workerRunning = projectBatch(
    afterSpawn,
    [
      fact('turn.queued', { turnId: workerTurnId, ordinal: 1, inputMessageId: workerMsgId }, 22, {
        scope: workerRunScope,
        stream: { kind: 'agent_session', id: workerAgentSessionId },
        streamSeq: 2,
      }),
      fact(
        'message.user.added',
        {
          message: {
            id: workerMsgId,
            agentSessionId: workerAgentSessionId,
            runId,
            turnId: workerTurnId,
            role: 'user',
            content: [{ type: 'text', text: 'Do W1' }],
          },
        },
        23,
        { scope: workerRunScope, stream: { kind: 'agent_session', id: workerAgentSessionId }, streamSeq: 3 },
      ),
      fact('turn.started', { turnId: workerTurnId, startedAt: '2026-01-01T00:00:03Z' }, 24, {
        scope: workerRunScope,
        stream: { kind: 'agent_session', id: workerAgentSessionId },
        streamSeq: 4,
      }),
    ],
    canonicalJson,
  );
  expect(() =>
    projectBatch(
      workerRunning,
      [
        fact(
          'message.user.added',
          {
            message: {
              id: 'msg-soft-bad' as MessageId,
              agentSessionId: workerAgentSessionId,
              runId,
              turnId: workerTurnId,
              role: 'user',
              content: [{ type: 'text', text: '[Soft Checkpoint · 15m elapsed]' }],
            },
          },
          25,
          {
            scope: workerRunScope,
            stream: { kind: 'agent_session', id: workerAgentSessionId },
            streamSeq: 5,
          },
        ),
      ],
      canonicalJson,
    ),
  ).toThrow('input does not match turn');
  const withSoftCheckpoint = projectBatch(
    workerRunning,
    [
      fact(
        'message.user.added',
        {
          steering: true,
          message: {
            id: 'msg-soft-ok' as MessageId,
            agentSessionId: workerAgentSessionId,
            runId,
            turnId: workerTurnId,
            role: 'user',
            content: [{ type: 'text', text: '[Soft Checkpoint · 15m elapsed]' }],
          },
        },
        25,
        { scope: workerRunScope, stream: { kind: 'agent_session', id: workerAgentSessionId }, streamSeq: 5 },
      ),
    ],
    canonicalJson,
  );
  expect(withSoftCheckpoint.surfaces[workerAgentSessionId]?.items.at(-1)?.message.role).toBe('user');

  expect(() =>
    projectBatch(
      workerRunning,
      [
        fact('turn.queued', { turnId: turn2Id, ordinal: 2, inputMessageId: msg2Id }, 25, {
          scope: mainRunScope,
          stream: { kind: 'agent_session', id: mainAgentSessionId },
          streamSeq: 11,
        }),
        fact(
          'message.user.added',
          {
            steering: true,
            message: {
              id: msg2Id,
              agentSessionId: mainAgentSessionId,
              runId,
              turnId: turn2Id,
              role: 'user',
              content: [{ type: 'text', text: '[User Steering Directive]' }],
            },
          },
          26,
          { scope: mainRunScope, stream: { kind: 'agent_session', id: mainAgentSessionId }, streamSeq: 12 },
        ),
      ],
      canonicalJson,
    ),
  ).toThrow('input does not match turn');
  const wokeMain = projectBatch(
    workerRunning,
    [
      fact('turn.queued', { turnId: turn2Id, ordinal: 2, inputMessageId: msg2Id }, 25, {
        scope: mainRunScope,
        stream: { kind: 'agent_session', id: mainAgentSessionId },
        streamSeq: 11,
      }),
      fact(
        'message.user.added',
        {
          message: {
            id: msg2Id,
            agentSessionId: mainAgentSessionId,
            runId,
            turnId: turn2Id,
            role: 'user',
            content: [{ type: 'text', text: '[User Steering Directive]' }],
          },
        },
        26,
        { scope: mainRunScope, stream: { kind: 'agent_session', id: mainAgentSessionId }, streamSeq: 12 },
      ),
    ],
    canonicalJson,
  );
  expect(wokeMain.turns[turn2Id]?.status).toBe('queued');
});

it('preserves high-water team concurrency in asyncCoordinator incremental backfill waves while rejecting > ceiling', () => {
  const workspaceId = 'workspace' as WorkspaceId;
  const sessionId = 'sess-async-conc' as SessionId;
  const runId = 'run-async-conc' as RunId;
  const mainAgentId = 'ag-async-main' as import('@saturn-universe/core').AgentId;
  const mainAgentSessionId = 'as-async-main' as AgentSessionId;
  const w1AgentId = 'ag-async-w1' as import('@saturn-universe/core').AgentId;
  const w1SessionId = 'as-async-w1' as AgentSessionId;
  const w2AgentId = 'ag-async-w2' as import('@saturn-universe/core').AgentId;
  const w2SessionId = 'as-async-w2' as AgentSessionId;
  const w3AgentId = 'ag-async-w3' as import('@saturn-universe/core').AgentId;
  const w3SessionId = 'as-async-w3' as AgentSessionId;
  const turn1Id = 'turn-async-1' as TurnId;
  const turn2Id = 'turn-async-2' as TurnId;
  const msg1Id = 'msg-async-1' as MessageId;
  const msg2Id = 'msg-async-2' as MessageId;
  const req1Id = 'req-async-1' as import('@saturn-universe/core').RequestId;
  const req2Id = 'req-async-2' as import('@saturn-universe/core').RequestId;
  const step1Id = 'step-async-1' as import('@saturn-universe/core').StepId;
  const step2Id = 'step-async-2' as import('@saturn-universe/core').StepId;
  const asst1Id = 'asst-async-1' as MessageId;
  const asst2Id = 'asst-async-2' as MessageId;

  const asyncConfig: RunConfig = {
    modeRef: 'review@1',
    teamAsyncCoordinator: true,
    teamMaxConcurrency: 5,
    model: { providerId: 'p', modelId: 'm', profileRef: 'prof' },
    policyVersion: '1',
    toolSetVersion: '4',
    limits: {
      maxModelAttempts: 10,
      maxToolCalls: 10,
      maxSteps: 10,
      maxTotalTokens: 10000,
      wallTimeMs: 60000,
      modelTimeoutMs: 10000,
      toolTimeoutMs: 10000,
      maxParallelTools: 2,
    },
    retry: { modelMaxAttemptsPerCall: 1, toolMaxAttemptsPerCall: 1, baseDelayMs: 10, maxDelayMs: 10 },
    responses: { storage: 'local_stateless' },
  };
  const runScope = { kind: 'run' as const, workspaceId, sessionId, runId };
  const mainSessionScope = {
    kind: 'agent_session' as const,
    workspaceId,
    sessionId,
    agentId: mainAgentId,
    agentSessionId: mainAgentSessionId,
  };
  const mainRunScope = { ...mainSessionScope, runId };
  const binding = {
    profileId: 'p',
    profileRevision: '1',
    endpointFingerprint: 'fp',
    credentialScopeRef: 'cred',
    modelId: 'm',
    codecId: 'saturn-responses',
    codecVersion: 1,
    compatibilityKey: 'ck',
    capabilityDigest: 'cd',
  };
  const makeResp = (
    requestId: import('@saturn-universe/core').RequestId,
    responseId: string,
    text: string,
  ) => {
    const outputItems = [
      {
        kind: 'message' as const,
        value: {
          type: 'message' as const,
          role: 'assistant' as const,
          id: `item-${responseId}`,
          content: [{ type: 'output_text', text }],
        },
      },
    ];
    return {
      requestId,
      providerResponseId: responseId,
      content: [{ type: 'text' as const, text }],
      toolCalls: [],
      turnDisposition: 'final' as const,
      finishReason: 'stop' as const,
      usage: { inputTokens: 10, outputTokens: 5, accuracy: 'reported' as const },
      continuation: {
        version: 1 as const,
        protocol: 'openai-responses' as const,
        binding,
        epochId: 'ep-1',
        responseId,
        sourceRequestId: requestId,
        requestInputDigest: canonicalJson([]),
        configurationDigest: 'cfg',
        outputItems,
        outputDigest: canonicalJson(outputItems.map((i) => i.value)),
        providerMetadata: {},
        capture: { source: 'wire_json' as const, complete: true as const },
      },
    };
  };
  const makeReq = (id: import('@saturn-universe/core').RequestId, turnId: TurnId, surfaceSeq: number) => ({
    id,
    callGroupId: `cg-${id}`,
    attempt: 1,
    agentSessionId: mainAgentSessionId,
    runId,
    turnId,
    model: asyncConfig.model,
    binding,
    responses: {
      version: 1 as const,
      binding,
      epochId: 'ep-1',
      decision: { kind: 'new' as const },
      fullInputDigest: canonicalJson([]),
      configurationDigest: 'cfg',
      replaySources: [],
      transport: { kind: 'local_replay' as const },
    },
    responsesOptions: asyncConfig.responses,
    output: { kind: 'text' as const },
    maxOutputTokens: 100,
    budget: { estimatedInputTokens: 10, reservedTotalTokens: 110, accuracy: 'tokenizer' as const },
    context: { surfaceSeq, selectedMessageIds: [], assemblyHash: 'ah', providerVersions: {} },
  });

  const wave1Team = { members: [{ id: 'w1', parent: 'main', task: 'Solve A' }], concurrency: 5 };
  const wave2TeamReported = { members: [{ id: 'w2', parent: 'main', task: 'Solve B' }], concurrency: 2 };
  const wave3TeamTooHigh = { members: [{ id: 'w3', parent: 'main', task: 'Solve C' }], concurrency: 6 };

  const afterWave1 = projectBatch(
    initialProjection(),
    [
      fact(
        'workspace.created',
        {
          workspace: {
            id: workspaceId,
            rootUri: 'file:///fixture',
            status: 'open',
            createdAt: '2026-01-01T00:00:00Z',
          },
        },
        1,
      ),
      fact(
        'agent.created',
        {
          agent: {
            id: mainAgentId,
            workspaceId,
            role: 'main',
            defaultScope: 'session',
            modeRef: 'review@1',
            createdAt: '2026-01-01T00:00:00Z',
          },
        },
        2,
        { streamSeq: 2 },
      ),
      fact(
        'session.created',
        {
          session: {
            id: sessionId,
            workspaceId,
            title: 'Async conc',
            status: 'open',
            createdAt: '2026-01-01T00:00:00Z',
          },
        },
        3,
        {
          scope: { kind: 'session', workspaceId, sessionId },
          stream: { kind: 'session', id: sessionId },
          streamSeq: 1,
        },
      ),
      fact(
        'agent_session.created',
        {
          agentSession: {
            id: mainAgentSessionId,
            workspaceId,
            agentId: mainAgentId,
            owner: { scope: 'session', sessionId },
            status: 'open',
            createdAt: '2026-01-01T00:00:00Z',
          },
        },
        4,
        { scope: mainSessionScope, stream: { kind: 'agent_session', id: mainAgentSessionId }, streamSeq: 1 },
      ),
      fact(
        'session.agent.bound',
        { binding: { sessionId, agentId: mainAgentId, agentSessionId: mainAgentSessionId, role: 'main' } },
        5,
        {
          scope: { kind: 'session', workspaceId, sessionId },
          stream: { kind: 'session', id: sessionId },
          streamSeq: 2,
        },
      ),
      fact('run.created', { runId, inputMessageId: msg1Id, workingDirectoryUri: 'file:///fixture' }, 6, {
        scope: runScope,
        stream: { kind: 'run', id: runId },
        streamSeq: 1,
      }),
      fact(
        'run.agent.attached',
        {
          membership: {
            runId,
            agentId: mainAgentId,
            agentSessionId: mainAgentSessionId,
            role: 'main',
            config: asyncConfig,
          },
        },
        7,
        { scope: runScope, stream: { kind: 'run', id: runId }, streamSeq: 2 },
      ),
      fact('turn.queued', { turnId: turn1Id, ordinal: 1, inputMessageId: msg1Id }, 8, {
        scope: mainRunScope,
        stream: { kind: 'agent_session', id: mainAgentSessionId },
        streamSeq: 2,
      }),
      fact(
        'message.user.added',
        {
          message: {
            id: msg1Id,
            agentSessionId: mainAgentSessionId,
            runId,
            turnId: turn1Id,
            role: 'user',
            content: [{ type: 'text', text: 'start' }],
          },
        },
        9,
        { scope: mainRunScope, stream: { kind: 'agent_session', id: mainAgentSessionId }, streamSeq: 3 },
      ),
      fact('run.started', { startedAt: '2026-01-01T00:00:01Z' }, 10, {
        scope: runScope,
        stream: { kind: 'run', id: runId },
        streamSeq: 3,
      }),
      fact('turn.started', { turnId: turn1Id, startedAt: '2026-01-01T00:00:01Z' }, 11, {
        scope: mainRunScope,
        stream: { kind: 'agent_session', id: mainAgentSessionId },
        streamSeq: 4,
      }),
      fact(
        'step.started',
        { step: { id: step1Id, turnId: turn1Id, ordinal: 1, kind: 'model', status: 'running' } },
        12,
        { scope: mainRunScope, stream: { kind: 'agent_session', id: mainAgentSessionId }, streamSeq: 5 },
      ),
      fact('model.requested', { stepId: step1Id, request: makeReq(req1Id, turn1Id, 4) }, 13, {
        scope: mainRunScope,
        stream: { kind: 'agent_session', id: mainAgentSessionId },
        streamSeq: 6,
      }),
      fact('model.responded', { stepId: step1Id, response: makeResp(req1Id, 'r1', 'wave 1') }, 14, {
        scope: mainRunScope,
        stream: { kind: 'agent_session', id: mainAgentSessionId },
        streamSeq: 7,
      }),
      fact(
        'message.assistant.added',
        {
          requestId: req1Id,
          message: {
            id: asst1Id,
            agentSessionId: mainAgentSessionId,
            runId,
            turnId: turn1Id,
            role: 'assistant',
            content: [{ type: 'text', text: 'wave 1' }],
            toolCalls: [],
          },
        },
        15,
        { scope: mainRunScope, stream: { kind: 'agent_session', id: mainAgentSessionId }, streamSeq: 8 },
      ),
      fact('step.completed', { stepId: step1Id }, 16, {
        scope: mainRunScope,
        stream: { kind: 'agent_session', id: mainAgentSessionId },
        streamSeq: 9,
      }),
      fact(
        'turn.completed',
        {
          turnId: turn1Id,
          finalMessageId: asst1Id,
          usage: { inputTokens: 10, outputTokens: 5, accuracy: 'reported' },
        },
        17,
        { scope: mainRunScope, stream: { kind: 'agent_session', id: mainAgentSessionId }, streamSeq: 10 },
      ),
      fact(
        'run.team.planned',
        {
          plannerAgentSessionId: mainAgentSessionId,
          decision: 'team',
          reason: 'Wave 1',
          team: wave1Team,
        },
        18,
        { scope: runScope, stream: { kind: 'run', id: runId }, streamSeq: 4 },
      ),
      fact(
        'agent.created',
        {
          agent: {
            id: w1AgentId,
            workspaceId,
            role: 'worker',
            defaultScope: 'run',
            modeRef: 'review@1',
            createdAt: '2026-01-01T00:00:02Z',
          },
        },
        19,
        { streamSeq: 3 },
      ),
      fact(
        'agent_session.created',
        {
          agentSession: {
            id: w1SessionId,
            workspaceId,
            agentId: w1AgentId,
            owner: { scope: 'run', sessionId, runId },
            status: 'open',
            createdAt: '2026-01-01T00:00:02Z',
          },
        },
        20,
        {
          scope: {
            kind: 'agent_session',
            workspaceId,
            sessionId,
            runId,
            agentId: w1AgentId,
            agentSessionId: w1SessionId,
          },
          stream: { kind: 'agent_session', id: w1SessionId },
          streamSeq: 1,
        },
      ),
      fact(
        'run.agent.attached',
        {
          membership: {
            runId,
            agentId: w1AgentId,
            agentSessionId: w1SessionId,
            role: 'worker',
            teamMemberId: 'w1',
            config: { ...asyncConfig, team: wave1Team, agentDepth: 1 },
          },
        },
        21,
        { scope: runScope, stream: { kind: 'run', id: runId }, streamSeq: 5 },
      ),
    ],
    canonicalJson,
  );
  expect(afterWave1.teams[runId]?.concurrency).toBe(5);

  const afterTurn2 = projectBatch(
    afterWave1,
    [
      fact('turn.queued', { turnId: turn2Id, ordinal: 2, inputMessageId: msg2Id }, 22, {
        scope: mainRunScope,
        stream: { kind: 'agent_session', id: mainAgentSessionId },
        streamSeq: 11,
      }),
      fact(
        'message.user.added',
        {
          message: {
            id: msg2Id,
            agentSessionId: mainAgentSessionId,
            runId,
            turnId: turn2Id,
            role: 'user',
            content: [{ type: 'text', text: 'backfill' }],
          },
        },
        23,
        { scope: mainRunScope, stream: { kind: 'agent_session', id: mainAgentSessionId }, streamSeq: 12 },
      ),
      fact('turn.started', { turnId: turn2Id, startedAt: '2026-01-01T00:00:03Z' }, 24, {
        scope: mainRunScope,
        stream: { kind: 'agent_session', id: mainAgentSessionId },
        streamSeq: 13,
      }),
      fact(
        'step.started',
        { step: { id: step2Id, turnId: turn2Id, ordinal: 1, kind: 'model', status: 'running' } },
        25,
        { scope: mainRunScope, stream: { kind: 'agent_session', id: mainAgentSessionId }, streamSeq: 14 },
      ),
      fact('model.requested', { stepId: step2Id, request: makeReq(req2Id, turn2Id, 13) }, 26, {
        scope: mainRunScope,
        stream: { kind: 'agent_session', id: mainAgentSessionId },
        streamSeq: 15,
      }),
      fact('model.responded', { stepId: step2Id, response: makeResp(req2Id, 'r2', 'wave 2') }, 27, {
        scope: mainRunScope,
        stream: { kind: 'agent_session', id: mainAgentSessionId },
        streamSeq: 16,
      }),
      fact(
        'message.assistant.added',
        {
          requestId: req2Id,
          message: {
            id: asst2Id,
            agentSessionId: mainAgentSessionId,
            runId,
            turnId: turn2Id,
            role: 'assistant',
            content: [{ type: 'text', text: 'wave 2' }],
            toolCalls: [],
          },
        },
        28,
        { scope: mainRunScope, stream: { kind: 'agent_session', id: mainAgentSessionId }, streamSeq: 17 },
      ),
      fact('step.completed', { stepId: step2Id }, 29, {
        scope: mainRunScope,
        stream: { kind: 'agent_session', id: mainAgentSessionId },
        streamSeq: 18,
      }),
      fact(
        'turn.completed',
        {
          turnId: turn2Id,
          finalMessageId: asst2Id,
          usage: { inputTokens: 10, outputTokens: 5, accuracy: 'reported' },
        },
        30,
        { scope: mainRunScope, stream: { kind: 'agent_session', id: mainAgentSessionId }, streamSeq: 19 },
      ),
    ],
    canonicalJson,
  );

  const afterWave2 = projectBatch(
    afterTurn2,
    [
      fact(
        'run.team.planned',
        {
          plannerAgentSessionId: mainAgentSessionId,
          decision: 'team',
          reason: 'Backfill wave 2 with smaller concurrency',
          team: wave2TeamReported,
        },
        31,
        { scope: runScope, stream: { kind: 'run', id: runId }, streamSeq: 6 },
      ),
      fact(
        'agent.created',
        {
          agent: {
            id: w2AgentId,
            workspaceId,
            role: 'worker',
            defaultScope: 'run',
            modeRef: 'review@1',
            createdAt: '2026-01-01T00:00:04Z',
          },
        },
        32,
        { streamSeq: 4 },
      ),
      fact(
        'agent_session.created',
        {
          agentSession: {
            id: w2SessionId,
            workspaceId,
            agentId: w2AgentId,
            owner: { scope: 'run', sessionId, runId },
            status: 'open',
            createdAt: '2026-01-01T00:00:04Z',
          },
        },
        33,
        {
          scope: {
            kind: 'agent_session',
            workspaceId,
            sessionId,
            runId,
            agentId: w2AgentId,
            agentSessionId: w2SessionId,
          },
          stream: { kind: 'agent_session', id: w2SessionId },
          streamSeq: 1,
        },
      ),
      fact(
        'run.agent.attached',
        {
          membership: {
            runId,
            agentId: w2AgentId,
            agentSessionId: w2SessionId,
            role: 'worker',
            teamMemberId: 'w2',
            config: { ...asyncConfig, team: wave2TeamReported, agentDepth: 1 },
          },
        },
        34,
        { scope: runScope, stream: { kind: 'run', id: runId }, streamSeq: 7 },
      ),
    ],
    canonicalJson,
  );
  expect(afterWave2.teams[runId]?.concurrency).toBe(5);
  expect(afterWave2.teams[runId]?.members.map((m) => m.id)).toEqual(['main', 'w1', 'w2']);

  expect(() =>
    projectBatch(
      afterTurn2,
      [
        fact(
          'run.team.planned',
          {
            plannerAgentSessionId: mainAgentSessionId,
            decision: 'team',
            reason: 'Wave 3',
            team: { members: wave3TeamTooHigh.members, concurrency: 5 },
          },
          31,
          { scope: runScope, stream: { kind: 'run', id: runId }, streamSeq: 6 },
        ),
        fact(
          'agent.created',
          {
            agent: {
              id: w3AgentId,
              workspaceId,
              role: 'worker',
              defaultScope: 'run',
              modeRef: 'review@1',
              createdAt: '2026-01-01T00:00:05Z',
            },
          },
          32,
          { streamSeq: 4 },
        ),
        fact(
          'agent_session.created',
          {
            agentSession: {
              id: w3SessionId,
              workspaceId,
              agentId: w3AgentId,
              owner: { scope: 'run', sessionId, runId },
              status: 'open',
              createdAt: '2026-01-01T00:00:05Z',
            },
          },
          33,
          {
            scope: {
              kind: 'agent_session',
              workspaceId,
              sessionId,
              runId,
              agentId: w3AgentId,
              agentSessionId: w3SessionId,
            },
            stream: { kind: 'agent_session', id: w3SessionId },
            streamSeq: 1,
          },
        ),
        fact(
          'run.agent.attached',
          {
            membership: {
              runId,
              agentId: w3AgentId,
              agentSessionId: w3SessionId,
              role: 'worker',
              teamMemberId: 'w3',
              config: { ...asyncConfig, team: wave3TeamTooHigh, agentDepth: 1 },
            },
          },
          34,
          { scope: runScope, stream: { kind: 'run', id: runId }, streamSeq: 7 },
        ),
      ],
      canonicalJson,
    ),
  ).toThrow('invalid team worker membership');
});

it('uses teamMaxConcurrency ceiling in projectTeamTurn under asyncCoordinator while enforcing the ceiling', () => {
  const state = initialProjection();
  const runId = 'run-proj-cap' as RunId;
  const mainAs = 'as-main' as AgentSessionId;
  const workerSessions = ['as-w1', 'as-w2', 'as-h1', 'as-h2'] as AgentSessionId[];
  state.indexes.mainMembershipByRun[runId] = mainAs;
  state.memberships[`${runId}:${mainAs}`] = {
    runId,
    agentId: 'ag-main' as AgentId,
    agentSessionId: mainAs,
    role: 'main',
    config: {
      modeRef: 'review@1',
      teamAsyncCoordinator: true,
      teamMaxConcurrency: 3,
      model: { providerId: 'p', modelId: 'm', profileRef: 'prof' },
      policyVersion: '1',
      toolSetVersion: '4',
      limits: {
        maxModelAttempts: 10,
        maxToolCalls: 10,
        maxSteps: 10,
        maxTotalTokens: 10000,
        wallTimeMs: 60000,
        modelTimeoutMs: 10000,
        toolTimeoutMs: 10000,
        maxParallelTools: 2,
      },
      retry: { modelMaxAttemptsPerCall: 1, toolMaxAttemptsPerCall: 1, baseDelayMs: 10, maxDelayMs: 10 },
      responses: { storage: 'local_stateless' },
    },
  };
  // Persisted team.concurrency is 2, while asyncCoordinator allows up to teamMaxConcurrency (3) non-main workers.
  state.teams[runId] = {
    runId,
    concurrency: 2,
    members: [
      { id: 'main', parent: null, agentSessionId: mainAs, status: 'completed', turnId: 't-main' as TurnId },
      {
        id: 'w1',
        parent: 'main',
        agentSessionId: workerSessions[0]!,
        status: 'running',
        turnId: 't-w1' as TurnId,
      },
      {
        id: 'w2',
        parent: 'main',
        agentSessionId: workerSessions[1]!,
        status: 'completed',
        turnId: 't-w2' as TurnId,
      },
      {
        id: 'h1',
        parent: 'w2',
        agentSessionId: workerSessions[2]!,
        status: 'running',
        turnId: 't-h1' as TurnId,
      },
      {
        id: 'h2',
        parent: 'w2',
        agentSessionId: workerSessions[3]!,
        status: 'queued',
        turnId: 't-h2' as TurnId,
      },
    ],
    tasks: [],
    inbox: [],
  };

  // Starting 3rd concurrent worker (h2) succeeds even though team.concurrency is 2 (3 <= teamMaxConcurrency=3).
  expect(() =>
    projectTeamTurn(
      state,
      {
        id: 't-h2' as TurnId,
        runId,
        agentSessionId: workerSessions[3]!,
        inputMessageId: 'm-h2' as MessageId,
        ordinal: 1,
        status: 'running',
      },
      fact('turn.started', { turnId: 't-h2' as TurnId, startedAt: '2026-01-01T00:00:05Z' }, 10, {
        scope: {
          kind: 'agent_session',
          workspaceId: 'w' as WorkspaceId,
          sessionId: 's' as SessionId,
          agentId: 'a' as AgentId,
          agentSessionId: workerSessions[3]!,
          runId,
        },
        stream: { kind: 'agent_session', id: workerSessions[3]! },
        streamSeq: 1,
      }),
    ),
  ).not.toThrow();

  // Attempting to start a 4th concurrent worker exceeds teamMaxConcurrency=3.
  const overflowSession = 'as-h3' as AgentSessionId;
  state.teams[runId] = {
    ...state.teams[runId]!,
    members: [
      ...state.teams[runId]!.members,
      { id: 'h3', parent: 'w2', agentSessionId: overflowSession, status: 'queued', turnId: 't-h3' as TurnId },
    ],
  };
  expect(() =>
    projectTeamTurn(
      state,
      {
        id: 't-h3' as TurnId,
        runId,
        agentSessionId: overflowSession,
        inputMessageId: 'm-h3' as MessageId,
        ordinal: 1,
        status: 'running',
      },
      fact('turn.started', { turnId: 't-h3' as TurnId, startedAt: '2026-01-01T00:00:06Z' }, 11, {
        scope: {
          kind: 'agent_session',
          workspaceId: 'w' as WorkspaceId,
          sessionId: 's' as SessionId,
          agentId: 'a' as AgentId,
          agentSessionId: overflowSession,
          runId,
        },
        stream: { kind: 'agent_session', id: overflowSession },
        streamSeq: 1,
      }),
    ),
  ).toThrow('team concurrency exceeded');
});

it('replays a session mode selection and rejects a selection with an active Run', () => {
  const workspaceId = 'workspace' as WorkspaceId;
  const sessionId = 'session' as SessionId;
  const runId = 'run' as RunId;
  const status = 'open' as const;
  const createdAt = '2026-01-01T00:00:00Z';
  const state = initialProjection();
  state.workspaces[workspaceId] = { id: workspaceId, rootUri: 'file:///fixture', status, createdAt };
  state.sessions[sessionId] = { id: sessionId, workspaceId, title: 'Fixture', status, createdAt };
  const selection = fact('session.mode.selected', { modeRef: 'beta@1' }, 1, {
    scope: { kind: 'session', workspaceId, sessionId },
    stream: { kind: 'session', id: sessionId },
  });
  expect(projectBatch(state, [selection], canonicalJson).sessions[sessionId]?.modeRef).toBe('beta@1');
  expect(state.sessions[sessionId]?.modeRef).toBeUndefined();

  state.runs[runId] = {
    id: runId,
    workspaceId,
    sessionId,
    createdAt,
    status: 'created',
    inputMessageId: 'message' as MessageId,
    workingDirectoryUri: 'file:///fixture',
  };
  state.indexes.runIdsBySession[sessionId] = [runId];
  expect(() => projectBatch(state, [selection], canonicalJson)).toThrow('session has active work');
  expect(state.sessions[sessionId]?.modeRef).toBeUndefined();
});
