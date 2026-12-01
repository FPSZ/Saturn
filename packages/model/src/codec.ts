import { createHash } from 'node:crypto';
import { canonicalJson } from '@saturn-universe/core';
import { z } from 'zod';
import type {
  ContentPart,
  JsonValue,
  ModelRequest,
  ModelToolCall,
  ModelCapabilities,
  ProtocolJsonObject,
  ResponsesCodec,
  ResponsesInputItem,
  ResponsesOutputItem,
} from '@saturn-universe/core';
import { GatewayError } from './errors.js';

export const digest = (value: unknown): string =>
  createHash('sha256').update(canonicalJson(value)).digest('hex');

const reasoningItemSchema = z.object({
  type: z.literal('reasoning'),
  id: z.string().min(1),
  summary: z.array(z.object({ type: z.literal('summary_text'), text: z.string() }).passthrough()),
});

export function isResponsesOutputItem(value: ProtocolJsonObject): boolean {
  return value.type === 'message' || value.type === 'reasoning' || value.type === 'function_call';
}

export function reasoningSummaryParts(value: ProtocolJsonObject): string[] {
  const texts = (source: unknown): string[] => {
    if (typeof source === 'string') return source.trim() ? [source] : [];
    if (!Array.isArray(source)) return [];
    return source.flatMap((part) => {
      const text = typeof part === 'string' ? part : part?.text;
      return typeof text === 'string' && text.trim() ? [text] : [];
    });
  };
  const summary = texts(value.summary);
  if (summary.length || hasEncryptedReasoning(value)) return summary;
  const content = texts(value.content);
  return content.length ? content : texts(value.reasoning_text);
}

export function hasEncryptedReasoning(value: ProtocolJsonObject): boolean {
  return typeof value.encrypted_content === 'string' && Boolean(value.encrypted_content.trim());
}

const item = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('message'),
      id: z.string().min(1),
      role: z.literal('assistant'),
      phase: z.enum(['commentary', 'final_answer']).nullish(),
      content: z.array(
        z.discriminatedUnion('type', [
          z.object({ type: z.literal('output_text'), text: z.string() }).passthrough(),
          z.object({ type: z.literal('refusal'), refusal: z.string() }).passthrough(),
        ]),
      ),
    })
    .passthrough(),
  reasoningItemSchema.extend({ encrypted_content: z.string().min(1) }).passthrough(),
  z
    .object({
      type: z.literal('function_call'),
      id: z.string().min(1),
      call_id: z.string().min(1),
      name: z.string().min(1),
      arguments: z.string(),
    })
    .passthrough(),
]);

export const responsesCodec: ResponsesCodec = {
  id: 'saturn-responses',
  version: 1,
  decodeOutput(items) {
    return items.map((value) => {
      if (!isResponsesOutputItem(value)) throw new GatewayError('unsupported_item');
      if (value.type === 'reasoning' && ('content' in value || 'reasoning_text' in value))
        throw new GatewayError('unsupported_capability');
      if (value.type === 'reasoning' && !hasEncryptedReasoning(value))
        throw new GatewayError('continuation_unavailable');
      if (!item.safeParse(value).success) throw new GatewayError('invalid_output');
      return { kind: value.type, value: structuredClone(value) } as ResponsesOutputItem;
    });
  },
  encodePart(part: ContentPart, bytes: Uint8Array, capabilities: ModelCapabilities): ResponsesInputItem {
    if (part.type === 'image') {
      if (!capabilities.images) throw new GatewayError('unsupported_capability');
      return {
        type: 'input_image',
        image_url: `data:${part.artifact.mediaType};base64,${Buffer.from(bytes).toString('base64')}`,
      };
    }
    if (part.type !== 'file' || !capabilities.files) throw new GatewayError('unsupported_capability');
    return {
      type: 'input_file',
      file_data: `data:${part.artifact.mediaType};base64,${Buffer.from(bytes).toString('base64')}`,
      filename: part.name,
    };
  },
  replayItem(output) {
    const input = { ...output.value };
    const removedOutputOnlyPaths: string[] = [];
    for (const key of ['status', 'created_by', 'parsed'])
      if (key in input) {
        delete input[key];
        removedOutputOnlyPaths.push(key);
      }
    return { input: input as import('@saturn-universe/core').ResponsesInputItem, removedOutputOnlyPaths };
  },
};

export const responsesCodecs = {
  get(id: string, version: number): ResponsesCodec {
    if (id !== responsesCodec.id || ![1, 2].includes(version))
      throw new GatewayError('unsupported_capability');
    return version === 1 ? responsesCodec : responsesCodecV2;
  },
};

const privateContent = z.array(z.object({ type: z.literal('reasoning_text'), text: z.string() }).strict());

export function normalizeReasoning<T extends import('@saturn-universe/core').ProtocolJsonObject>(
  value: T,
): {
  value: T;
  removed: string[];
} {
  if (value.type !== 'reasoning') return { value, removed: [] };
  if (
    ('content' in value && value.content !== null && !privateContent.safeParse(value.content).success) ||
    ('reasoning_text' in value && value.reasoning_text !== null && typeof value.reasoning_text !== 'string')
  )
    throw new GatewayError('invalid_output');
  const normalized: Record<string, import('@saturn-universe/core').JsonValue> = { ...value };
  const removed = ['content', 'reasoning_text'].filter((key) => key in normalized);
  for (const key of removed) delete normalized[key];
  return { value: normalized as T, removed };
}

export const responsesCodecV2: ResponsesCodec = {
  ...responsesCodec,
  version: 2,
  decodeOutput(items, binding) {
    if (items.some((value) => value.type === 'reasoning' && !hasEncryptedReasoning(value)))
      throw new GatewayError('continuation_unavailable');
    return responsesCodec.decodeOutput(
      items.map((value) => normalizeReasoning(value).value),
      binding,
    );
  },
};

export function decodeToolCalls(
  request: ModelRequest,
  outputItems: readonly ResponsesOutputItem[],
): ModelToolCall[] {
  const toolCalls: ModelToolCall[] = outputItems.flatMap((item, outputIndex) => {
    if (item.kind !== 'function_call') return [];
    const name =
      request.tools.find((tool) => tool.wireName === item.value.name)?.canonicalName ?? item.value.name;
    let args: ModelToolCall['arguments'];
    try {
      args = { kind: 'json', value: JSON.parse(item.value.arguments) as JsonValue };
    } catch {
      args = { kind: 'invalid', raw: item.value.arguments, reason: 'Invalid JSON arguments' };
    }
    return [{ outputIndex, providerCallId: item.value.call_id, toolName: name, arguments: args }];
  });
  if (new Set(toolCalls.map((call) => call.providerCallId)).size !== toolCalls.length)
    throw new GatewayError('invalid_output');
  return toolCalls;
}
