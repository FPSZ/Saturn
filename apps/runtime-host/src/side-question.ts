import { modelConfiguration, RuntimeError } from '@saturn-universe/core';
import type {
  AgentExecutionScope,
  ContextAssembly,
  Hash,
  ModelGateway,
  ModelRequest,
  RequestId,
  ResponsesInputItem,
  RunConfig,
  TurnId,
} from '@saturn-universe/core';
import type { HostCommandResults } from '@saturn-universe/protocol';

export async function answerSideQuestion(
  {
    gateway,
    hash,
    signal,
    requestId,
  }: { gateway: ModelGateway; hash: Hash; signal: AbortSignal; requestId: RequestId },
  {
    assembly,
    config,
    route,
    turnId,
    question,
  }: {
    assembly: ContextAssembly;
    config: RunConfig;
    route: AgentExecutionScope;
    turnId: TurnId;
    question: string;
  },
): Promise<HostCommandResults['session.btw']> {
  const { binding, model } = assembly;
  const { capabilities } = await gateway.describe(model);
  const { instructionPlacement, reasoningModel, reasoningEfforts } = capabilities.responses;
  const reasoning = reasoningModel
    ? ['minimal', 'low'].find((effort) => reasoningEfforts.includes(effort))
    : undefined;
  const responsesOptions = {
    storage: 'local_stateless' as const,
    ...(reasoning ? { reasoning: { effort: reasoning } } : {}),
  };
  const instructions = assembly.messages
    .flatMap((message) => (message.role === 'system' ? [message.content] : []))
    .join('\n\n');
  const boundary = [
    'This is a temporary side question. Answer only the side question below, briefly.',
    'No tools are available. Do not continue, change, or take any action on the main task.',
    'Use the preceding conversation as read-only context.',
    '',
    question,
  ].join('\n');
  const fullInput: ResponsesInputItem[] = [
    ...assembly.responses.fullInput,
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: boundary }] },
  ];
  const output = { kind: 'text' as const };
  const configurationDigest = hash(
    modelConfiguration({
      binding,
      instructions,
      placement: instructionPlacement,
      tools: [],
      output,
      reasoning: responsesOptions.reasoning,
    }),
  );
  const fullInputDigest = hash(fullInput);
  const maxOutputTokens = Math.min(512, capabilities.maxOutputTokens);
  const estimatedInputTokens = assembly.estimate.inputTokens + Math.ceil(boundary.length / 3);
  const request: ModelRequest = {
    id: requestId,
    callGroupId: requestId,
    attempt: 1,
    agentSessionId: route.agentSessionId,
    runId: route.runId,
    turnId,
    model,
    binding,
    messages: [
      ...assembly.messages,
      { role: 'user', sourceBackgroundId: 'btw', content: [{ type: 'text', text: boundary }] },
    ],
    responses: {
      ...assembly.responses,
      epochId: hash({ requestId, configurationDigest, fullInputDigest }),
      decision: { kind: 'new' },
      configurationDigest,
      fullInput,
      fullInputDigest,
      replaySources: [],
    },
    responsesOptions,
    tools: [],
    output,
    maxOutputTokens,
    budget: {
      estimatedInputTokens,
      reservedTotalTokens: estimatedInputTokens + maxOutputTokens,
      accuracy: 'conservative_estimate',
    },
    context: {
      surfaceSeq: assembly.surfaceSeq,
      selectedMessageIds: assembly.selectedMessageIds,
      assemblyHash: assembly.assemblyHash,
      providerVersions: assembly.providerVersions,
    },
  };
  const response = await gateway.generate(request, {
    signal,
    promptCacheOnly: true,
    timeoutMs: Math.min(config.limits.modelTimeoutMs, 25_000),
  });
  const answer = response.content
    .flatMap((part) => (part.type === 'text' ? [part.text] : []))
    .join('\n')
    .trim();
  if (!answer) throw new RuntimeError('BTW_NO_ANSWER', 'The provider returned no text for the side question');
  return { answer };
}
