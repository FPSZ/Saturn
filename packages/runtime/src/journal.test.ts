import { expect, it } from 'vitest';
import type { RuntimeEvent, RunId, EventId, EventPosition, StepId, RequestId } from '@saturn-universe/core';
import { CausationIndex } from './journal.js';

function event(index: number): RuntimeEvent<'model.failed'> {
  return {
    type: 'model.failed',
    eventVersion: 1,
    envelopeVersion: 1,
    id: `event:${index}` as EventId,
    scope: {
      kind: 'agent_session',
      workspaceId: 'w',
      sessionId: 's',
      agentId: 'a',
      agentSessionId: 'as',
      runId: 'run',
    },
    stream: { kind: 'agent_session', id: 'as' },
    streamSeq: index + 1,
    position: String(index + 1) as EventPosition,
    occurredAt: '2026-01-01T00:00:00Z',
    recordedAt: '2026-01-01T00:00:00Z',
    payload: {
      stepId: `step:${index}` as StepId,
      requestId: `request:${index}` as RequestId,
      error: {
        code: 'protocol',
        message: 'sensitive payload diagnostic',
        retryable: false,
        outcomeUnknown: false,
      },
      chargedUsage: { inputTokens: 0, outputTokens: 0, accuracy: 'reported' },
    },
    metadata: {
      actor: { kind: 'runtime', id: 'test' },
      correlationId: 'correlation',
      causationId: null,
      commandId: 'command',
      commandHash: 'hash',
      commandEventIndex: 0,
      commandEventCount: 1,
    },
  } as RuntimeEvent<'model.failed'>;
}

it('retains bounded cause identifiers and correlation without keeping response/request payloads', () => {
  const index = new CausationIndex();
  for (let n = 0; n < 5000; n++) index.add(event(n));
  expect(index.facts.size).toBe(4096);
  expect(index.through).toBe('5000');
  expect(JSON.stringify([...index.facts.values()])).not.toContain('sensitive payload diagnostic');
  expect([...index.facts.values()].at(-1)).toMatchObject({
    id: 'event:4999',
    requestId: 'request:4999',
    correlationId: 'correlation',
  });
});

it('marks terminal runs so the journal can release their cause cache', () => {
  const index = new CausationIndex();
  const failed = event(0);
  index.add({
    ...failed,
    type: 'run.failed',
    scope: {
      kind: 'run',
      workspaceId: failed.scope.workspaceId,
      sessionId: failed.scope.sessionId,
      runId: failed.scope.runId,
    },
    stream: { kind: 'run', id: 'run' as RunId },
    payload: {
      error: { code: 'LIMIT', message: 'limit', retryable: false },
      usage: { inputTokens: 0, outputTokens: 0, accuracy: 'reported' },
    },
  } as RuntimeEvent<'run.failed'>);
  expect(index.terminal).toBe(true);
});
