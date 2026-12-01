import { canonicalJson } from '@saturn-universe/core';
import type { AgentInput, Message, RunCheckpoint, SurfaceReader } from '@saturn-universe/core';
import { modelToolOutcome } from '@saturn-universe/context';

export async function createRunCheckpoint(
  reader: SurfaceReader,
  input: AgentInput,
  prior?: RunCheckpoint,
): Promise<RunCheckpoint | undefined> {
  const surface = await reader.read(input.agentSessionId);
  const messages = surface.items
    .filter(({ active, message }) => active && message.turnId === input.turnId)
    .map(({ message }) => message);
  const calls = new Map(
    messages.flatMap((message) =>
      message.role === 'assistant' ? message.toolCalls.map((call) => [call.id, call] as const) : [],
    ),
  );
  const results = messages.filter((message) => message.role === 'tool');
  if (!results.some(({ result }) => result.outcome.status === 'success' || result.effect === 'applied'))
    return;
  const resultLines = results.map(({ result }) => {
    const call = calls.get(result.toolCallId);
    const args = call?.arguments.kind === 'json' ? clipped(canonicalJson(call.arguments.value), 130) : '';
    const outcome = modelToolOutcome(result);
    const excerpt =
      outcome.status === 'success'
        ? (outcome.content.find((part) => part.type === 'text')?.text ?? '')
        : outcome.error.code;
    return `${call?.toolName ?? 'tool'} ${args} [${result.effect}/${outcome.status}] id=${result.toolCallId} ${clipped(excerpt, 140)}`;
  });
  const lastNote = messages
    .filter((m) => m.role === 'assistant')
    .map(text)
    .filter(Boolean)
    .at(-1);
  const summary = [
    'A previous run reached a budget boundary. These are recorded observations. Continue the original task from completed work. Verify workspace state before attempting another write.',
    ...(prior ? [`Previous checkpoint excerpt: ${clipped(prior.summary, 576)}`] : []),
    ...(lastNote ? [`Last assistant observation: ${clipped(lastNote, 384)}`] : []),
    `${results.length} tools settled in this run. Recent results (use read_tool_result for full results where available):`,
    ...resultLines.slice(-8),
  ].join('\n');
  return {
    sourceRunId: input.runId,
    originalInputId: prior?.originalInputId ?? input.inputMessageId,
    summary,
  };
}

function clipped(value: string, limit: number) {
  const bytes = Buffer.from(value);
  return bytes.length <= limit
    ? value
    : bytes
        .subarray(0, limit)
        .toString('utf8')
        .replace(/\uFFFD$/, '') + '…';
}

function text(message: Message): string {
  return message.role === 'tool'
    ? ''
    : message.content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n');
}
