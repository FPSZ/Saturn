import { z } from 'zod';
import type { AssistantContent, ModelMessage, ToolModelMessage, UserContent } from 'ai';
import type { ModelRequest, ProtocolJsonObject, ProviderProtocol } from '@saturn-universe/core';
import { GatewayError } from './errors.js';

export type SdkProtocol = Exclude<ProviderProtocol, 'openai-responses'>;

const messageContent = z.array(z.record(z.string(), z.json()));
const objectJson = z.record(z.string(), z.json());

export function parseJson(value: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return undefined;
  }
}

function requiredString(value: unknown): string {
  if (typeof value !== 'string') throw new GatewayError('invalid_request');
  return value;
}

// Only replay metadata used by the protocol's message encoder.
type ReplayOptions =
  | { google: { thoughtSignature: string } }
  | { anthropic: { signature: string } }
  | { anthropic: { redactedData: string } };

export function replayOptions(protocol: SdkProtocol, metadata: unknown): ReplayOptions | undefined {
  if (protocol === 'openai-chat') return undefined;
  const key = protocol === 'gemini' ? 'google' : 'anthropic';
  const namespace = z.object({ [key]: z.unknown() }).safeParse(metadata).data?.[key];
  if (protocol === 'gemini') {
    const signature = z.object({ thoughtSignature: z.string() }).safeParse(namespace).data;
    return signature ? { google: signature } : undefined;
  }
  const result = z
    .object({ signature: z.string().optional(), redactedData: z.string().optional() })
    .safeParse(namespace).data;
  if (result?.signature !== undefined) return { anthropic: { signature: result.signature } };
  if (result?.redactedData !== undefined) return { anthropic: { redactedData: result.redactedData } };
  return undefined;
}

function userPart(part: ProtocolJsonObject): Exclude<UserContent, string>[number] {
  if (part.type === 'input_text') return { type: 'text', text: requiredString(part.text) };
  if (part.type !== 'input_image' && part.type !== 'input_file') throw new GatewayError('unsupported_item');
  const source = requiredString(part.type === 'input_image' ? part.image_url : part.file_data);
  const data = /^data:([\w.+-]+\/[\w.+-]+);base64,([a-z\d+/]*={0,2})$/i.exec(source);
  if (!data?.[1] || data[2] === undefined) throw new GatewayError('unsupported_item');
  return {
    type: 'file',
    data: { type: 'data', data: data[2] },
    mediaType: data[1],
    ...(typeof part.filename === 'string' ? { filename: part.filename } : {}),
  };
}

export function sdkMessages(request: ModelRequest, protocol: SdkProtocol) {
  const system = [request.responses.instructions ?? ''];
  const messages: ModelMessage[] = [];
  const callNames = new Map<string, string>();
  const assistant = (part: Exclude<AssistantContent, string>[number]) => {
    const last = messages.at(-1);
    if (last?.role === 'assistant' && Array.isArray(last.content)) last.content.push(part);
    else messages.push({ role: 'assistant', content: [part] });
  };
  const result = (part: ToolModelMessage['content'][number]) => {
    const last = messages.at(-1);
    if (last?.role === 'tool') last.content.push(part);
    else messages.push({ role: 'tool', content: [part] });
  };

  for (const item of request.responses.fullInput) {
    switch (item.type) {
      case 'message': {
        const parts = messageContent.safeParse(item.content);
        if (!parts.success) throw new GatewayError('invalid_request');
        if (item.role === 'system' || item.role === 'developer') {
          for (const part of parts.data) {
            if (part.type !== 'input_text') throw new GatewayError('unsupported_item');
            system.push(requiredString(part.text));
          }
        } else if (item.role === 'user') messages.push({ role: 'user', content: parts.data.map(userPart) });
        else if (item.role === 'assistant') {
          for (const part of parts.data) {
            if (part.type !== 'output_text' && part.type !== 'refusal')
              throw new GatewayError('unsupported_item');
            const providerOptions = replayOptions(protocol, part.provider_options);
            assistant({
              type: 'text',
              text: requiredString(part.type === 'refusal' ? part.refusal : part.text),
              ...(providerOptions ? { providerOptions } : {}),
            });
          }
        } else throw new GatewayError('unsupported_item');
        break;
      }
      case 'reasoning': {
        const providerOptions = replayOptions(protocol, item.provider_options);
        if (protocol === 'openai-chat' || providerOptions) {
          const parts = messageContent.safeParse(item.summary);
          if (!parts.success) throw new GatewayError('invalid_request');
          assistant({
            type: 'reasoning',
            text: parts.data.map((part) => requiredString(part.text)).join(''),
            ...(providerOptions ? { providerOptions } : {}),
          });
        }
        break;
      }
      case 'function_call': {
        const toolCallId = requiredString(item.call_id);
        const toolName = requiredString(item.name);
        if (callNames.has(toolCallId)) throw new GatewayError('continuation_mismatch');
        callNames.set(toolCallId, toolName);
        const providerOptions = replayOptions(protocol, item.provider_options);
        const args = objectJson.safeParse(parseJson(requiredString(item.arguments)));
        assistant({
          type: 'tool-call',
          toolCallId,
          toolName,
          // Invalid arguments are reported by Saturn in the associated tool result.
          input: args.success ? args.data : {},
          ...(providerOptions ? { providerOptions } : {}),
        });
        break;
      }
      case 'function_call_output': {
        const toolCallId = requiredString(item.call_id);
        const toolName = callNames.get(toolCallId);
        if (toolName === undefined) throw new GatewayError('continuation_mismatch');
        callNames.delete(toolCallId);
        const value = requiredString(item.output);
        const parsed = z.json().safeParse(parseJson(value));
        result({
          type: 'tool-result',
          toolCallId,
          toolName,
          output: parsed.success ? { type: 'json', value: parsed.data } : { type: 'text', value },
        });
        break;
      }
      default:
        throw new GatewayError('unsupported_item');
    }
  }
  return { system: system.filter(Boolean).join('\n\n'), messages };
}
