import { describe, expect, it } from 'vitest';
import type {
  AgentSessionId,
  AssistantMessage,
  EventId,
  EventPosition,
  MessageId,
  RunId,
  ToolCall,
  ToolCallId,
  ToolMessage,
  TurnId,
  UserMessage,
} from '@saturn-universe/core';
import {
  initialSurface,
  reduceSurface as applySurface,
  type SurfaceState,
  type SurfaceEvent,
} from './index.js';

function reduceSurface(state: SurfaceState, event: SurfaceEvent): SurfaceState {
  if (event.type === 'message.assistant.added') {
    const requestId = 'fixture-request' as import('@saturn-universe/core').RequestId;
    const binding: import('@saturn-universe/core').ProviderBinding = {
      profileId: 'fixture',
      profileRevision: '1',
      endpointFingerprint: 'local',
      credentialScopeRef: 'none',
      modelId: 'fixture',
      codecId: 'fixture',
      codecVersion: 1,
      compatibilityKey: 'fixture',
      capabilityDigest: 'fixture',
    };
    const plan: import('@saturn-universe/core').ResponsesHistoryPlan = {
      version: 1,
      binding,
      epochId: 'fixture',
      decision: { kind: 'new' },
      fullInput: [],
      fullInputDigest: 'fixture',
      configurationDigest: 'fixture',
      replaySources: [],
      transport: { kind: 'local_replay' },
    };
    const request: import('@saturn-universe/core').ModelRequest = {
      id: requestId,
      callGroupId: 'fixture',
      attempt: 1,
      agentSessionId: state.agentSessionId,
      runId,
      turnId,
      model: { providerId: 'fixture', modelId: 'fixture', profileRef: 'fixture' },
      binding,
      messages: [],
      responses: plan,
      responsesOptions: { storage: 'local_stateless' },
      tools: [],
      output: { kind: 'text' },
      maxOutputTokens: 10,
      budget: { estimatedInputTokens: 10, reservedTotalTokens: 20, accuracy: 'conservative_estimate' },
      context: {
        surfaceSeq: state.lastStreamSeq,
        selectedMessageIds: state.items.map((item) => item.message.id),
        assemblyHash: 'fixture',
        providerVersions: {},
      },
    };
    const response: import('@saturn-universe/core').ModelResponse = {
      requestId,
      providerResponseId: 'fixture',
      content: event.payload.message.content,
      toolCalls: event.payload.message.toolCalls.map((call, outputIndex) => ({
        outputIndex,
        providerCallId: call.providerCallId,
        toolName: call.toolName,
        arguments: call.arguments,
      })),
      continuation: {
        version: 1,
        protocol: 'openai-responses',
        binding,
        epochId: 'fixture',
        responseId: 'fixture',
        sourceRequestId: requestId,
        requestInputDigest: 'fixture',
        configurationDigest: 'fixture',
        outputItems: [],
        outputDigest: 'fixture',
        providerMetadata: {},
        capture: { source: 'wire_json', complete: true },
      },
      turnDisposition: 'tool_calls',
      finishReason: 'tool_calls',
      usage: { inputTokens: 10, outputTokens: 10, accuracy: 'reported' },
    };
    state = {
      ...state,
      requests: {
        ...state.requests,
        [requestId]: {
          eventId: 'fixture-request-event' as EventId,
          request,
          response,
          responseEventId: 'fixture-response-event' as EventId,
        },
      },
    };
    event = { ...event, payload: { ...event.payload, requestId } };
  }
  return applySurface(state, event);
}

const agentSessionId = 'agent-session' as AgentSessionId;
const runId = 'run' as RunId;
const turnId = 'turn' as TurnId;
const firstCall = 'call-a' as ToolCallId;
const secondCall = 'call-b' as ToolCallId;
const assistantId = 'assistant' as MessageId;
const base = { agentSessionId, runId, turnId };
const assistant: AssistantMessage = {
  ...base,
  id: assistantId,
  role: 'assistant',
  content: [],
  toolCalls: [firstCall, secondCall].map((id, callIndex) => ({
    id,
    assistantMessageId: assistantId,
    providerCallId: `provider-${callIndex}`,
    callIndex,
    toolName: 'lookup',
    toolVersion: '1',
    arguments: { kind: 'json', value: {} },
  })),
};
const user: UserMessage = {
  ...base,
  id: 'user' as MessageId,
  role: 'user',
  content: [{ type: 'text', text: 'hello' }],
};
function event(
  seq: number,
  value:
    | { type: 'agent_session.created' }
    | { type: 'message.user.added'; message: UserMessage }
    | { type: 'message.assistant.added'; message: AssistantMessage }
    | { type: 'tool.call.requested'; turnId: TurnId; call: ToolCall }
    | { type: 'tool.call.settled'; message: ToolMessage },
): SurfaceEvent {
  const { type, ...payload } = value;
  return {
    type,
    payload,
    scope: {
      kind: 'agent_session',
      agentSessionId,
      runId,
      turnId,
      workspaceId: 'w',
      sessionId: 's',
      agentId: 'a',
    },
    stream: { kind: 'agent_session', id: agentSessionId },
    id: `event-${seq}` as EventId,
    streamSeq: seq,
    position: String(seq) as EventPosition,
    envelopeVersion: 1,
    eventVersion: 1,
    occurredAt: '2026-11-10T00:00:00Z',
    recordedAt: '2026-11-10T00:00:00Z',
    metadata: {
      actor: { kind: 'runtime', id: 'test' },
      commandId: 'c',
      commandHash: 'h',
      correlationId: 'c',
      causationId: null,
      commandEventIndex: 0,
      commandEventCount: 1,
    },
  } as unknown as SurfaceEvent;
}
function tool(id: string, toolCallId: ToolCallId): ToolMessage {
  return {
    ...base,
    id: id as MessageId,
    role: 'tool',
    result: { toolCallId, outcome: { status: 'success', content: [] }, effect: 'none' },
  };
}

describe('surface projection', () => {
  it('orders out-of-order settlements by call index and blocks a new message while pending', () => {
    const initial = initialSurface(agentSessionId, '0' as EventPosition);
    const created = reduceSurface(initial, event(1, { type: 'agent_session.created' }));
    const input = reduceSurface(created, event(2, { type: 'message.user.added', message: user }));
    const requested = reduceSurface(input, event(3, { type: 'message.assistant.added', message: assistant }));
    const firstRequested = reduceSurface(
      requested,
      event(4, { type: 'tool.call.requested', turnId, call: assistant.toolCalls[0]! }),
    );
    const bothRequested = reduceSurface(
      firstRequested,
      event(5, { type: 'tool.call.requested', turnId, call: assistant.toolCalls[1]! }),
    );
    const second = reduceSurface(
      bothRequested,
      event(6, { type: 'tool.call.settled', message: tool('result-b', secondCall) }),
    );
    expect(second.groups[0]?.complete).toBe(false);
    expect(() =>
      reduceSurface(
        second,
        event(7, { type: 'message.user.added', message: { ...user, id: 'next' as MessageId } }),
      ),
    ).toThrow('pending');
    const complete = reduceSurface(
      second,
      event(7, { type: 'tool.call.settled', message: tool('result-a', firstCall) }),
    );
    expect(complete.items.map((item) => item.message.id)).toEqual([
      'user',
      'assistant',
      'result-a',
      'result-b',
    ]);
    expect(complete.groups[0]?.settledCallIds).toEqual([firstCall, secondCall]);
    expect(complete.groups[0]?.complete).toBe(true);
    expect(requested.items).toHaveLength(2);
  });
  it('rejects duplicate settlement and gaps, and ignores another stream', () => {
    const created = reduceSurface(
      initialSurface(agentSessionId, '0' as EventPosition),
      event(1, { type: 'agent_session.created' }),
    );
    const requested = reduceSurface(
      created,
      event(2, { type: 'message.assistant.added', message: assistant }),
    );
    expect(() =>
      reduceSurface(requested, event(3, { type: 'tool.call.settled', message: tool('result-a', firstCall) })),
    ).toThrow('not requested');
    expect(() =>
      reduceSurface(
        requested,
        event(3, {
          type: 'tool.call.requested',
          turnId,
          call: { ...assistant.toolCalls[0]!, toolName: 'other' },
        }),
      ),
    ).toThrow('does not match');
    const firstRequested = reduceSurface(
      requested,
      event(3, { type: 'tool.call.requested', turnId, call: assistant.toolCalls[0]! }),
    );
    expect(() =>
      reduceSurface(
        firstRequested,
        event(4, { type: 'tool.call.requested', turnId, call: assistant.toolCalls[0]! }),
      ),
    ).toThrow('duplicate');
    const settled = reduceSurface(
      firstRequested,
      event(4, { type: 'tool.call.settled', message: tool('result-a', firstCall) }),
    );
    expect(() =>
      reduceSurface(settled, event(5, { type: 'tool.call.settled', message: tool('another', firstCall) })),
    ).toThrow('already settled');
    expect(() =>
      reduceSurface(settled, event(6, { type: 'tool.call.settled', message: tool('result-b', secondCall) })),
    ).toThrow('gap');
    expect(
      reduceSurface(settled, {
        ...event(5, { type: 'agent_session.created' }),
        scope: {
          ...event(5, { type: 'agent_session.created' }).scope,
          kind: 'agent_session',
          agentSessionId: 'other' as AgentSessionId,
        } as import('@saturn-universe/core').AgentExecutionScope,
      } as SurfaceEvent),
    ).toBe(settled);
  });
});
