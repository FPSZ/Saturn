import { z } from 'zod';
import { mcpEnvVarNamePattern, mcpHeaderNamePattern, mcpServerNamePattern } from '@saturn-universe/protocol';

const toolNames = z
  .array(z.string().min(1).max(128))
  .max(128)
  .refine((names) => new Set(names).size === names.length);
const options = {
  tools: toolNames.optional(),
  read_only_tools: toolNames.optional(),
  timeout_ms: z.number().int().min(1).max(600000).optional(),
};
const envMap = z.record(z.string().regex(mcpEnvVarNamePattern), z.string().max(8192));
const headerMap = z.record(z.string().regex(mcpHeaderNamePattern), z.string().max(8192));
const httpUrl = z
  .string()
  .min(1)
  .max(4096)
  .refine((value) => {
    if (!/^https?:\/\//i.test(value)) return false;
    if (/\$\{[A-Za-z_][A-Za-z0-9_]*(?::-[^}]*)?\}/.test(value)) return true;
    try {
      const parsed = new URL(value);
      return parsed.protocol === 'http:' || parsed.protocol === 'https:';
    } catch {
      return false;
    }
  });
const server = z
  .discriminatedUnion('transport', [
    z.strictObject({
      transport: z.literal('stdio'),
      command: z.string().min(1).max(4096),
      args: z.array(z.string().max(4096)).max(64).optional(),
      env: envMap.optional(),
      ...options,
    }),
    z.strictObject({
      transport: z.literal('http'),
      url: httpUrl,
      headers: headerMap.optional(),
      ...options,
    }),
  ])
  .refine((item) => item.read_only_tools?.every((name) => !item.tools || item.tools.includes(name)) ?? true);

export const mcpServersSchema = z
  .record(z.string().regex(mcpServerNamePattern), server)
  .refine((servers) => Object.keys(servers).length <= 16);
