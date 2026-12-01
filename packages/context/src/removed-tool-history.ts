import { canonicalJson } from '@saturn-universe/core';
import type {
  AssistantMessage,
  HistoryBuildInput,
  MessageId,
  SurfaceItem,
  ToolCall,
  ToolCallId,
  ToolOutcome,
} from '@saturn-universe/core';
import { toolResultTextPage } from './tool-output.js';

const argumentBytes = 512;
const resultBytes = 1024;

export interface RemovedToolHistory {
  readonly assistants: ReadonlyMap<MessageId, AssistantMessage>;
  readonly calls: ReadonlySet<ToolCallId>;
}

export function projectRemovedToolHistory(
  {
    modeRef,
    historicalRunModes,
    tools,
    selection,
  }: Pick<HistoryBuildInput, 'modeRef' | 'historicalRunModes' | 'tools' | 'selection'>,
  items: readonly SurfaceItem[],
): RemovedToolHistory | undefined {
  if (!modeRef || !historicalRunModes) return undefined;
  const available = new Set(tools.map(({ canonicalName }) => canonicalName));
  const assistants = new Map<MessageId, AssistantMessage>();
  const calls = new Set<ToolCallId>();
  const outcomes = new Map<ToolCallId, ToolOutcome>();
  for (const { message } of items) {
    if (message.role === 'tool') outcomes.set(message.result.toolCallId, message.result.outcome);
  }
  for (const { message } of items) {
    const historicalMode = historicalRunModes[message.runId];
    if (
      message.role !== 'assistant' ||
      message.turnId === selection.requiredTurnId ||
      !historicalMode ||
      historicalMode === modeRef
    )
      continue;
    const removed = message.toolCalls.filter(({ toolName }) => !available.has(toolName));
    if (!removed.length) continue;
    for (const call of removed) calls.add(call.id);
    assistants.set(message.id, {
      ...message,
      toolCalls: message.toolCalls.filter(({ id }) => !calls.has(id)),
      content: [
        ...message.content,
        ...removed.map((call) => ({
          type: 'text' as const,
          text: summarize(call, outcomes.get(call.id)),
        })),
      ],
    });
  }
  return assistants.size ? { assistants, calls } : undefined;
}

function summarize(call: ToolCall, outcome: ToolOutcome | undefined): string {
  const args = call.arguments.kind === 'json' ? canonicalJson(call.arguments.value) : call.arguments.raw;
  const bytes = Buffer.from(args);
  let end = Math.min(bytes.length, argumentBytes);
  while (end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end--;
  const argumentsText = bytes.toString('utf8', 0, end) + (end < bytes.length ? '… [truncated]' : '');
  const page = outcome && toolResultTextPage(outcome, { maxBytes: resultBytes });
  const resultText = page
    ? page.text + (page.nextByteOffset === null ? '' : '… [truncated]')
    : '(unavailable)';
  return [
    `[Historical tool unavailable in the current Mode: ${call.toolName}]`,
    `Arguments: ${argumentsText}`,
    `Result${outcome ? ` (${outcome.status})` : ''}: ${resultText}`,
  ].join('\n');
}
