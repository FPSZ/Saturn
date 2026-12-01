import { expect, it } from 'vitest';
import type {
  AgentSessionId,
  EventId,
  Message,
  MessageId,
  RunId,
  SurfaceItem,
  ToolCall,
  ToolCallId,
  TurnId,
} from '@saturn-universe/core';
import { projectRemovedToolHistory } from './removed-tool-history.js';

it('summarizes only unavailable tools from an earlier Mode and preserves mixed assistant messages', () => {
  const runId = 'first-run' as RunId;
  const turnId = 'first-turn' as TurnId;
  const agentSessionId = 'session' as AgentSessionId;
  const assistantId = 'assistant' as MessageId;
  const call = (toolName: string, callIndex: number): ToolCall => ({
    id: toolName as ToolCallId,
    assistantMessageId: assistantId,
    providerCallId: 'provider-' + toolName,
    callIndex,
    toolName,
    toolVersion: '1',
    arguments: { kind: 'invalid', raw: '📚'.repeat(300) + 'argument-tail', reason: 'invalid JSON' },
  });
  const removed = call('legacy', 0);
  const retained = call('shared', 1);
  const item = (message: Message): SurfaceItem => ({
    message,
    sourceEventId: 'source' as EventId,
    orderSeq: 1,
    orderPart: 0,
    active: true,
  });
  const assistant = item({
    id: assistantId,
    runId,
    turnId,
    agentSessionId,
    role: 'assistant',
    content: [{ type: 'text', text: 'Original text' }],
    toolCalls: [removed, retained],
  });
  const result = item({
    id: 'result' as MessageId,
    runId,
    turnId,
    agentSessionId,
    role: 'tool',
    result: {
      toolCallId: removed.id,
      effect: 'none',
      outcome: {
        status: 'error',
        error: { code: 'UNAVAILABLE', message: '测'.repeat(500) + 'result-tail', retryable: false },
      },
    },
  });
  const input = {
    modeRef: 'beta@1',
    historicalRunModes: { [runId]: 'alpha@1' },
    tools: [
      {
        canonicalName: 'shared',
        wireName: 'provider_shared',
        description: '',
        version: '1',
        inputSchema: {},
      },
    ],
    selection: { requiredTurnId: 'next-turn' as TurnId, relevantTurnIds: [], keepRecentTurns: 2 },
  };
  const projection = projectRemovedToolHistory(input, [assistant, result]);
  const projected = projection?.assistants.get(assistantId);
  expect(projection?.calls).toEqual(new Set([removed.id]));
  expect(projected?.toolCalls).toEqual([retained]);
  expect(projected?.content[0]).toEqual({ type: 'text', text: 'Original text' });
  const summary = projected?.content[1];
  expect(summary?.type).toBe('text');
  if (summary?.type !== 'text') throw new Error('Expected history summary');
  expect(summary.text).toContain('Historical tool unavailable in the current Mode: legacy');
  expect(summary.text).toContain('Result (error): UNAVAILABLE:');
  expect(summary.text.match(/\[truncated\]/g)).toHaveLength(2);
  expect(summary.text).not.toMatch(/argument-tail|result-tail|\ufffd|provider-legacy/);
  expect(assistant.message).toMatchObject({ toolCalls: [removed, retained] });
  expect(projectRemovedToolHistory({ ...input, modeRef: 'alpha@1' }, [assistant, result])).toBeUndefined();
  expect(
    projectRemovedToolHistory({ ...input, selection: { ...input.selection, requiredTurnId: turnId } }, [
      assistant,
      result,
    ]),
  ).toBeUndefined();
});
