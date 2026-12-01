import { createHash, randomUUID } from 'node:crypto';
import { canonicalJson, DEFAULT_MODE_REF, streamsRequiredForCommit } from '@saturn-universe/core';
import type {
  ModelCapabilities,
  ProviderBinding,
  RunConfig,
  EventIntent,
  EventType,
  ScopeFor,
  EventDataMap,
  EventId,
  CommitRequest,
  CommandId,
  ModelRequest,
  ModelResponse,
  AssistantMessage,
  ToolCall,
  ResponsesCodec,
  ResponsesHistoryPlan,
  RequestId,
  MessageId,
} from '@saturn-universe/core';
import type { SqliteStore } from '@saturn-universe/storage';

export const hash = (value: unknown): string =>
  createHash('sha256').update(canonicalJson(value)).digest('hex');
export const time = '2026-11-10T00:00:00.000Z';
export const binding: ProviderBinding = {
  profileId: 'fixture',
  profileRevision: '1',
  endpointFingerprint: 'local',
  credentialScopeRef: 'none',
  modelId: 'fixed',
  codecId: 'fixture',
  codecVersion: 1,
  compatibilityKey: 'fixture-v1',
  capabilityDigest: 'fixed',
};
export const capabilities: ModelCapabilities = {
  contextWindow: 32000,
  maxOutputTokens: 1024,
  tools: true,
  parallelToolCalls: true,
  structuredOutput: true,
  streaming: false,
  images: false,
  files: false,
  responses: {
    store: 'supported',
    encryptedReasoning: 'required',
    encryptedContentInclude: 'supported',
    assistantPhase: 'supported',
    reasoningModel: true,
    reasoningEfforts: ['low'],
    reasoningSummary: false,
    reasoningContexts: [],
    instructionPlacement: 'instructions',
    parallelToolCallsParameter: true,
    truncation: 'explicit_disabled',
    metadataParameter: false,
  },
};
export const config: RunConfig = {
  modeRef: DEFAULT_MODE_REF,
  model: { providerId: 'fixture', profileRef: 'fixture@1', modelId: 'fixed' },
  policyVersion: '1',
  toolSetVersion: '1',
  responses: { storage: 'local_stateless' },
  limits: {
    maxModelAttempts: 20,
    maxToolCalls: 50,
    maxSteps: 100,
    maxTotalTokens: 200000,
    wallTimeMs: 1800000,
    modelTimeoutMs: 120000,
    toolTimeoutMs: 60000,
    maxParallelTools: 4,
  },
  retry: { modelMaxAttemptsPerCall: 3, toolMaxAttemptsPerCall: 3, baseDelayMs: 100, maxDelayMs: 1000 },
};
export const codec: ResponsesCodec = {
  id: 'fixture',
  version: 1,
  decodeOutput() {
    throw new Error('This fixture does not decode wire output');
  },
  replayItem(item) {
    return {
      input: item.value as import('@saturn-universe/core').ResponsesInputItem,
      removedOutputOnlyPaths: [],
    };
  },
};
export const toolDefinition: import('@saturn-universe/core').ToolDefinition = {
  name: 'read',
  version: '1',
  description: 'fixed read fixture',
  inputSchema: { type: 'object' },
  source: { kind: 'builtin' },
  effects: 'read',
  supportsIdempotencyKey: false,
  supportsReconcile: true,
  concurrency: 'parallel',
  timeoutMs: 1000,
};
export function event<T extends EventType>(
  type: T,
  scope: ScopeFor<T>,
  payload: EventDataMap[T],
): EventIntent {
  return {
    id: randomUUID() as EventId,
    type,
    scope,
    payload,
    eventVersion: 1,
    occurredAt: time,
    causationId: null,
  } as EventIntent;
}
export async function command(
  store: SqliteStore,
  events: readonly EventIntent[],
  extra: CommitRequest['expected'] = [],
): Promise<import('@saturn-universe/core').CommitReceipt> {
  const { state } = await store.snapshot();
  const streams = streamsRequiredForCommit(events);
  return store.commit({
    commandId: randomUUID() as CommandId,
    commandHash: hash(events),
    correlationId: 'fixture',
    actor: { kind: 'runtime', id: 'fixture' },
    hostEpoch: store.epoch,
    expected: [...streams.entries()]
      .map(([key, stream]) => ({ stream, lastSeq: state.streams[key] ?? 0 }))
      .concat(extra),
    events,
  });
}
export function modelPair(
  route: import('@saturn-universe/core').AgentExecutionScope,
  turnId: import('@saturn-universe/core').TurnId,
  plan: ResponsesHistoryPlan,
  calls: boolean,
) {
  const requestId = randomUUID() as RequestId;
  const assistantId = randomUUID() as MessageId;
  const toolCalls: readonly ToolCall[] = calls
    ? [0, 1].map((callIndex) => ({
        id: randomUUID() as import('@saturn-universe/core').ToolCallId,
        assistantMessageId: assistantId,
        providerCallId: `call_${callIndex}`,
        callIndex,
        toolName: 'read',
        toolVersion: '1',
        arguments: { kind: 'json', value: { path: String(callIndex) } },
      }))
    : [];
  const output: import('@saturn-universe/core').ResponsesOutputItem[] = [
    {
      kind: 'reasoning',
      value: { type: 'reasoning', id: 'rs', summary: [], encrypted_content: 'opaque-ciphertext' },
    },
    {
      kind: 'message',
      value: {
        type: 'message',
        id: 'native-message',
        role: 'assistant',
        phase: calls ? 'commentary' : 'final_answer',
        content: [{ type: 'output_text', text: calls ? 'reading' : 'done' }],
      },
    },
    ...toolCalls.map((call) => ({
      kind: 'function_call' as const,
      value: {
        type: 'function_call' as const,
        id: `fc_${call.callIndex}`,
        call_id: call.providerCallId,
        name: 'read',
        arguments: JSON.stringify({ path: String(call.callIndex) }),
      },
    })),
  ];
  const request: ModelRequest = {
    id: requestId,
    callGroupId: requestId,
    attempt: 1,
    agentSessionId: route.agentSessionId,
    runId: route.runId,
    turnId,
    model: config.model,
    binding,
    messages: [],
    responses: plan,
    responsesOptions: config.responses,
    tools: [],
    output: { kind: 'text' },
    maxOutputTokens: 100,
    budget: { estimatedInputTokens: 20, reservedTotalTokens: 120, accuracy: 'conservative_estimate' },
    context: { surfaceSeq: 0, selectedMessageIds: [], assemblyHash: 'fixture', providerVersions: {} },
  };
  const content = [{ type: 'text' as const, text: calls ? 'reading' : 'done' }];
  const response: ModelResponse = {
    requestId,
    providerResponseId: 'response',
    content,
    toolCalls: toolCalls.map((call, i) => ({
      outputIndex: i + 2,
      providerCallId: call.providerCallId,
      toolName: 'read',
      arguments: call.arguments,
    })),
    continuation: {
      version: 1,
      protocol: 'openai-responses',
      binding,
      epochId: plan.epochId,
      responseId: 'response',
      sourceRequestId: requestId,
      requestInputDigest: plan.fullInputDigest,
      configurationDigest: plan.configurationDigest,
      outputItems: output,
      outputDigest: hash(output.map((item) => item.value)),
      providerMetadata: {},
      capture: { source: 'wire_json', complete: true },
    },
    turnDisposition: calls ? 'tool_calls' : 'final',
    finishReason: calls ? 'tool_calls' : 'stop',
    usage: { inputTokens: 20, outputTokens: 10, accuracy: 'reported' },
  };
  const assistant: AssistantMessage = {
    id: assistantId,
    agentSessionId: route.agentSessionId,
    runId: route.runId,
    turnId,
    role: 'assistant',
    content,
    toolCalls,
  };
  return { request, response, assistant };
}
